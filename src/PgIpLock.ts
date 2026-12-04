/*!
 * I'm Queue Software Project
 * Copyright (C) 2025  imqueue.com <support@imqueue.com>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 * If you want to use this code in a closed source (commercial) project, you can
 * purchase a proprietary commercial license. Please contact us at
 * <support@imqueue.com> to get commercial licensing options.
 */
import { type Notification } from 'pg';
import { ident, literal } from 'pg-format';
import { clearInterval } from 'node:timers';
import { SCHEMA_NAME, SHUTDOWN_TIMEOUT, UNIQUE_LOCK_TTL } from './constants.js';
import { type AnyLock } from './types/index.js';
import { type PgIpLockOptions } from './types/PgIpLockOptions.js';
type Timeout = NodeJS.Timeout;

// number of attempts to bootstrap the lock schema before giving up: the
// idempotent ddl can transiently fail when several fresh connections
// bootstrap the same schema concurrently (postgres catalog races), and a
// retry lets the IF NOT EXISTS clauses converge
const SCHEMA_BOOTSTRAP_RETRIES = 5;
const SCHEMA_BOOTSTRAP_RETRY_DELAY = 100;

// per-connection, per-schema single-flight bootstrap: a client that has
// begun (or finished) creating a lock schema must not race the ddl again
// from a concurrent lock on the same connection. Keyed by the client so a
// recreated client (on reconnect) bootstraps afresh.
const schemaBootstrap = new WeakMap<object, Map<string, Promise<void>>>();

const NOTIFY_LOCK_BODY = `
            BEGIN PERFORM PG_NOTIFY(OLD.channel, '1'); RETURN OLD; END; `;

const DEADLOCK_CHECK_BODY = `
            DECLARE num_apps INTEGER;
            BEGIN
                SELECT count(query) INTO num_apps
                FROM pg_stat_activity
                WHERE application_name = old_app;
                IF num_apps > 0 THEN
                    RAISE EXCEPTION 'Duplicate channel for app %', new_app
                    USING DETAIL = 'LOCKED';
                END IF;
                RETURN new_app;
            END; 
            `;

/**
 * Implements manageable inter-process locking mechanism over
 * existing PostgreSQL connection for a given `LISTEN` channel.
 *
 * It uses periodic locks acquire retries and implements graceful shutdown
 * using `SIGINT`, `SIGTERM` and `SIGABRT` OS signals, by which safely releases
 * an acquired lock, which causes an event to other similar running instances
 * on another processes (or on another hosts) to capture free lock.
 *
 * By running inside Docker containers this would work flawlessly on
 * implementation auto-scaling services, as docker destroys containers
 * gracefully.
 *
 * Currently, the only known issue could happen only if, for example, database
 * or software (or hardware) in the middle will cause a silent disconnect. For
 * some period of time, despite the fact that there are other live potential
 * listeners some messages can go into void. This time period can be tuned by
 * bypassing wanted `acquireInterval` argument. By the way, take into account
 * that too short period and number of running services may cause huge flood of
 * lock acquire requests to a database, so selecting the proper number should be
 * a thoughtful trade-off between overall system load and reliability level.
 *
 * Usually you do not need to instantiate this class directly - it will be done
 * by a PgPubSub instances on their needs. Therefore, you may re-use this piece
 * of code in some other implementations, so it is exported as is.
 */
export class PgIpLock implements AnyLock {
    /**
     * DB lock schema name getter
     *
     */
    public get schemaName(): string {
        const suffix = this.uniqueKey ? '_unique' : '';

        return ident(SCHEMA_NAME + suffix);
    }

    /**
     * Calls destroy() on all created instances at a time
     *
     */
    public static async destroy(): Promise<void> {
        await Promise.all(
            PgIpLock.instances.slice().map(lock => lock.destroy()),
        );
    }

    /**
     * Returns true if at least one instance was created, false - otherwise
     *
     */
    public static hasInstances(): boolean {
        return PgIpLock.instances.length > 0;
    }

    private static instances: PgIpLock[] = [];
    private acquired = false;
    private lockedReported = false;
    private notifyHandler?: (message: Notification) => void;
    private acquireHandler?: (channel: string) => void;
    private acquireTimer?: Timeout;

    /**
     * @param channel - source channel name to manage locking on
     * @param options - lock instantiate options
     * @param uniqueKey - unique key for specific message
     */
    public constructor(
        /**
         * Channel this lock guards. One lock row exists per channel, so this is
         * what the competing processes contend over.
         */
        public readonly channel: string,

        /**
         * Connection, schema and retry settings for this lock.
         */
        public readonly options: PgIpLockOptions,

        /**
         * Optional content key making the lock a de-duplication marker for one
         * specific payload rather than a listener election for the channel.
         * Supplied by the execution-lock path; see `EXECUTION_LOCK`.
         */
        public readonly uniqueKey?: string,
    ) {
        this.channel = `__${PgIpLock.name}__:${channel.replace(
            RX_LOCK_CHANNEL,
            '',
        )}`;
        PgIpLock.instances.push(this);
    }

    /**
     * Initializes inter-process locks storage in database and starts
     * listening of lock release events, as well as initializes lock
     * acquire retry timer.
     *
     */
    public async init(): Promise<void> {
        await this.ensureSchema();

        if (this.notifyHandler && !this.uniqueKey) {
            this.options.pgClient.on('notification', this.notifyHandler);
        }

        if (!~PgIpLock.instances.indexOf(this)) {
            PgIpLock.instances.push(this);
        }

        if (!this.uniqueKey) {
            await this.listen();

            // noinspection TypeScriptValidateTypes
            if (!this.acquireTimer) {
                this.acquireTimer = setInterval(
                    () => this.retryAcquire(),
                    this.options.acquireInterval,
                );
            }
        }
    }

    /**
     * This would provide release handler which will be called once the
     * lock is released and the channel name would be bypassed to a given
     * handler
     *
     * @param handler - called with the channel name when this lock changes hands
     */
    public onRelease(handler: (channel: string) => void): void {
        if (this.notifyHandler) {
            throw new TypeError(
                'Release handler for IPC lock has been already set up!',
            );
        }

        this.notifyHandler = (message): void => {
            // we should skip messages from pub/sub channels and listen
            // only to those which are ours
            if (message.channel === this.channel) {
                handler(this.channel.replace(RX_LOCK_CHANNEL, ''));
            }
        };

        this.options.pgClient.on('notification', this.notifyHandler);
    }

    /**
     * This would provide a late acquire handler which will be called once the
     * lock is taken over by the retry timer, with the channel name bypassed
     * to a given handler.
     *
     * Acquiring the lock is only ever half of the caller's job - the other
     * half (issuing `LISTEN`, in the PgPubSub case) happens right after
     * acquire() returns true. When the first attempt loses to another
     * process, that caller is long gone by the time the timer wins the lock,
     * so without this handler the second half never runs and the lock is held
     * by a process that does nothing with it - forever, since a held lock
     * keeps every other process away too.
     *
     * @param handler - called with the channel name when this lock changes hands
     */
    public onAcquire(handler: (channel: string) => void): void {
        if (this.acquireHandler) {
            throw new TypeError(
                'Acquire handler for IPC lock has been already set up!',
            );
        }

        this.acquireHandler = handler;
    }

    /**
     * Acquires a lock on the current channel. Returns true on success,
     * false - otherwise
     *
     */
    public async acquire(): Promise<boolean> {
        try {
            if (this.uniqueKey) {
                await this.acquireUniqueLock();
            } else {
                await this.acquireChannelLock();
            }

            this.acquired = true;

            if (this.lockedReported) {
                // state change: we were locked out and just took over, which
                // means the previous holder's connection is gone
                this.lockedReported = false;
                this.options.logger.info(
                    `PgIpLock: acquired '${this.publicChannel}' - the ` +
                        'previous holder is gone',
                );
            }
        } catch (err) {
            // will throw, because insert duplicates existing lock
            this.acquired = false;

            const pgErr = err as { code?: string; detail?: string };

            if (pgErr.code === 'P0001' && pgErr.detail === 'LOCKED') {
                // expected under singleListener, but the transition is worth
                // one line: "someone else owns it" must be distinguishable
                // from "everything is fine"
                if (!this.lockedReported) {
                    this.lockedReported = true;
                    this.options.logger.info(
                        `PgIpLock: '${this.publicChannel}' is held by ` +
                            'another process, retrying every ' +
                            `${this.options.acquireInterval}ms`,
                    );
                }
            } else {
                this.options.logger.error(err);
            }
        }

        return this.acquired;
    }

    /**
     * Timer-driven acquire attempt. Notifies the acquire handler on success,
     * which is what makes a late takeover complete instead of leaving the
     * lock held but unused.
     *
     * The notification lives here rather than inside acquire() on purpose:
     * acquire() is also called directly by whoever set the handler up, and
     * notifying from there would call that caller back into itself.
     *
     */
    private async retryAcquire(): Promise<void> {
        if (this.acquired) {
            return;
        }

        try {
            if (await this.acquire()) {
                this.acquireHandler?.(this.publicChannel);
            }
        } catch (err) {
            this.options.logger.error(err);
        }
    }

    /**
     * Channel name without the internal lock prefix, for log messages
     *
     */
    private get publicChannel(): string {
        return this.channel.replace(RX_LOCK_CHANNEL, '');
    }

    /**
     * Ensures the lock schema exists, bootstrapping it at most once per
     * connection: concurrent locks on the same client await a single shared
     * bootstrap instead of racing the (idempotent) ddl. A failed bootstrap
     * is not memoized, so a later lock may retry it.
     *
     */
    private ensureSchema(): Promise<void> {
        const client = this.options.pgClient as object;
        let perClient = schemaBootstrap.get(client);

        if (!perClient) {
            perClient = new Map();
            schemaBootstrap.set(client, perClient);
        }

        let ready = perClient.get(this.schemaName);

        if (!ready) {
            ready = this.bootstrapSchema();
            perClient.set(this.schemaName, ready);
            ready.catch(() => perClient?.delete(this.schemaName));
        }

        return ready;
    }

    /**
     * Creates the lock schema, table, functions and triggers. Retries on
     * transient failures (concurrent catalog races between fresh
     * connections bootstrapping the same schema); logs and rethrows on a
     * persistent failure (e.g. missing ddl privileges) so it is visible.
     *
     */
    private async bootstrapSchema(): Promise<void> {
        let lastError: unknown;

        for (let attempt = 0; attempt < SCHEMA_BOOTSTRAP_RETRIES; attempt++) {
            try {
                if (this.options.lockSetup === 'ensure') {
                    await this.ensureLock();

                    return;
                }

                await this.createSchema();
                await Promise.all([
                    this.createLock(),
                    this.createDeadlockCheck(),
                ]);

                return;
            } catch (err) {
                lastError = err;

                await new Promise(resolve =>
                    setTimeout(resolve, SCHEMA_BOOTSTRAP_RETRY_DELAY),
                );
            }
        }

        this.options.logger.error(
            'PgIpLock: lock schema initialization failed, ' +
                'locking may not work properly!',
            lastError,
        );

        throw lastError;
    }

    /**
     * Acquires a lock with ID
     *
     */
    private async acquireUniqueLock(): Promise<void> {
        // processed-message markers (see onNotificationLockExec) expire
        // by TTL; cleanup rides along in the same round-trip
        // noinspection SqlResolve
        await this.options.pgClient.query(`
            WITH expired AS (
                DELETE FROM ${this.schemaName}.lock
                WHERE created_at < NOW() - MAKE_INTERVAL(
                    secs => ${UNIQUE_LOCK_TTL}
                )
            )
            INSERT INTO ${this.schemaName}.lock (id, channel, app)
            VALUES (
                ${literal(this.uniqueKey)},
                ${literal(this.channel)},
                ${literal(this.options.pgClient.appName)}
            ) ON CONFLICT (id) DO
            UPDATE SET app = ${this.schemaName}.deadlock_check(
                ${this.schemaName}.lock.app,
                ${literal(this.options.pgClient.appName)}
            )
        `);
    }

    /**
     * Acquires a lock by unique channel
     *
     */
    private async acquireChannelLock(): Promise<void> {
        // noinspection SqlResolve
        await this.options.pgClient.query(`
            INSERT INTO ${this.schemaName}.lock (channel, app)
            VALUES (
                ${literal(this.channel)},
                ${literal(this.options.pgClient.appName)}
            ) ON CONFLICT (channel) DO
                UPDATE SET app = ${this.schemaName}.deadlock_check(
                ${this.schemaName}.lock.app,
                ${literal(this.options.pgClient.appName)}
            )
        `);
    }

    /**
     * Releases acquired lock on this channel. After lock is released, another
     * running process or host would be able to acquire the lock.
     *
     */
    public async release(): Promise<void> {
        if (!this.acquired) {
            // nothing to release: releasing a lock this instance does not
            // hold would delete the actual holder's record and allow
            // duplicate processing
            return;
        }

        if (this.uniqueKey) {
            // noinspection SqlResolve
            await this.options.pgClient.query(`
                DELETE FROM ${this.schemaName}.lock
                WHERE id=${literal(this.uniqueKey)}
            `);
        } else {
            // noinspection SqlResolve
            await this.options.pgClient.query(`
                DELETE FROM ${this.schemaName}.lock
                WHERE channel=${literal(this.channel)}
            `);
        }

        this.acquired = false;
    }

    /**
     * Returns current lock state, true if acquired, false - otherwise.
     *
     */
    public isAcquired(): boolean {
        return this.acquired;
    }

    /**
     * Destroys this lock properly.
     *
     */
    public async destroy(): Promise<void> {
        try {
            const queries: Promise<any>[] = [this.release()];

            if (!this.uniqueKey) {
                queries.push(this.unlisten());
            }

            this.dispose();

            await Promise.all(queries);
        } catch (err) {
            // do not crash - just log
            this.options.logger?.error?.(err);
        }
    }

    /**
     * Frees all local resources held by this lock (acquire timer, client
     * notification listener, global registry entry) without touching the
     * database. Used directly when the underlying connection is already
     * dead (e.g. on reconnect) and as a part of destroy().
     */
    public dispose(): void {
        if (this.notifyHandler) {
            // detach only: the handler is kept, so a re-init() of the same
            // instance re-attaches it (documented re-use behavior)
            this.options.pgClient.off('notification', this.notifyHandler);
        }

        if (this.acquireTimer) {
            // noinspection TypeScriptValidateTypes
            clearInterval(this.acquireTimer);
            delete this.acquireTimer;
        }

        const index = PgIpLock.instances.indexOf(this);

        if (~index) {
            PgIpLock.instances.splice(index, 1);
        }

        this.acquired = false;
    }

    /**
     * Starts listening lock release channel
     *
     */
    private async listen(): Promise<void> {
        await this.options.pgClient.query(`LISTEN ${ident(this.channel)}`);
    }

    /**
     * Stops listening lock release channel
     *
     */
    private async unlisten(): Promise<void> {
        await this.options.pgClient.query(`UNLISTEN ${ident(this.channel)}`);
    }

    /**
     * Creates lock db schema
     *
     */
    private async createSchema(): Promise<void> {
        await this.options.pgClient.query(`
            CREATE SCHEMA IF NOT EXISTS ${this.schemaName}
        `);
    }

    /**
     * Creates lock table with delete trigger, which notifies on record removal
     *
     */
    private async createLock(): Promise<void> {
        // istanbul ignore if
        if (this.uniqueKey) {
            await this.createUniqueLock();

            return;
        }

        await this.createChannelLock();
    }

    /**
     * Creates unique locks by IDs in the database
     *
     */
    private async createUniqueLock(): Promise<void> {
        // idempotent, non-destructive bootstrap: never DROP the table (a
        // concurrent bootstrap could wipe a freshly inserted lock row and
        // lose a message). The unique schema is dedicated (schemaName has
        // the _unique suffix), so migrating from an older shape only means
        // adding the created_at column when it is missing.
        await this.options.pgClient.query(`
            CREATE TABLE IF NOT EXISTS ${this.schemaName}."lock" (
                "id" CHARACTER VARYING NOT NULL PRIMARY KEY,
                "channel" CHARACTER VARYING NOT NULL,
                "app" CHARACTER VARYING NOT NULL,
                "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )
        `);
        await this.options.pgClient.query(`
            ALTER TABLE ${this.schemaName}."lock"
                ADD COLUMN IF NOT EXISTS "created_at"
                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
        `);
        await this.options.pgClient.query(`
            DROP TRIGGER IF EXISTS notify_release_lock_trigger
                ON ${this.schemaName}.lock
        `);
    }

    /**
     * Creates locks by channel names in the database
     *
     */
    private async createChannelLock(): Promise<void> {
        // the channel schema is dedicated (no _unique suffix) and only ever
        // holds a channel-keyed table, so no destructive migration is
        // needed - a plain idempotent create is safe under concurrency
        await this.options.pgClient.query(`
            CREATE TABLE IF NOT EXISTS ${this.schemaName}."lock" (
                "channel" CHARACTER VARYING NOT NULL PRIMARY KEY,
                "app" CHARACTER VARYING NOT NULL
            )
        `);
        // noinspection SqlResolve
        await this.options.pgClient.query(`
            CREATE OR REPLACE FUNCTION ${this.schemaName}.notify_lock()
            RETURNS TRIGGER LANGUAGE PLPGSQL AS $$${NOTIFY_LOCK_BODY}$$
        `);

        await this.options.pgClient.query(`
            DROP TRIGGER IF EXISTS notify_release_lock_trigger 
                ON ${this.schemaName}.lock
        `);

        try {
            await this.options.pgClient.query(`
                CREATE CONSTRAINT TRIGGER notify_release_lock_trigger
                    AFTER DELETE ON ${this.schemaName}.lock
                    DEFERRABLE INITIALLY DEFERRED
                    FOR EACH ROW EXECUTE PROCEDURE ${
                        this.schemaName
                    }.notify_lock()
            `);
        } catch {
            /* ignore */
        }
    }

    /**
     * Creates what the lock needs only where it is missing, in one `DO`
     * block (so one transaction) that first takes a transaction advisory lock
     * on the lock table's name. Copies starting together wait for each other
     * there instead of taking table and trigger locks in opposite orders, and
     * once everything exists not one DDL command runs.
     *
     */
    private async ensureLock(): Promise<void> {
        const schema = this.schemaName;
        const raw = literal(SCHEMA_NAME + (this.uniqueKey ? '_unique' : ''));
        const table = `format('%I.lock', ${raw})::regclass`;
        const hasFunction = (name: string, body: string) => `EXISTS (
                SELECT 1 FROM pg_proc p
                JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = ${raw} AND p.proname = ${literal(name)}
                    AND p.prosrc = ${literal(body)}
            )`;
        const hasTrigger = `EXISTS (
                SELECT 1 FROM pg_trigger
                WHERE tgrelid = ${table}
                    AND tgname = 'notify_release_lock_trigger'
            )`;
        const columns = this.uniqueKey
            ? `"id" CHARACTER VARYING NOT NULL PRIMARY KEY,
                    "channel" CHARACTER VARYING NOT NULL,
                    "app" CHARACTER VARYING NOT NULL,
                    "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()`
            : `"channel" CHARACTER VARYING NOT NULL PRIMARY KEY,
                    "app" CHARACTER VARYING NOT NULL`;
        const trigger = this.uniqueKey
            ? `IF NOT EXISTS (
                SELECT 1 FROM pg_attribute
                WHERE attrelid = ${table} AND attname = 'created_at'
                    AND NOT attisdropped
            ) THEN
                ALTER TABLE ${schema}."lock" ADD COLUMN "created_at"
                    TIMESTAMPTZ NOT NULL DEFAULT NOW();
            END IF;
            IF ${hasTrigger} THEN
                DROP TRIGGER notify_release_lock_trigger ON ${schema}.lock;
            END IF;`
            : `IF NOT ${hasFunction('notify_lock', NOTIFY_LOCK_BODY)} THEN
                CREATE OR REPLACE FUNCTION ${schema}.notify_lock()
                RETURNS TRIGGER LANGUAGE PLPGSQL AS $$${NOTIFY_LOCK_BODY}$$;
            END IF;
            IF NOT ${hasTrigger} THEN
                CREATE CONSTRAINT TRIGGER notify_release_lock_trigger
                    AFTER DELETE ON ${schema}.lock
                    DEFERRABLE INITIALLY DEFERRED
                    FOR EACH ROW EXECUTE PROCEDURE ${schema}.notify_lock();
            END IF;`;

        await this.options.pgClient.query(`DO $ensure$ BEGIN
            PERFORM pg_advisory_xact_lock(hashtext(${literal(`${schema}.lock`)}));
            IF NOT EXISTS (
                SELECT 1 FROM pg_namespace WHERE nspname = ${raw}
            ) THEN
                CREATE SCHEMA ${schema};
            END IF;
            IF to_regclass(format('%I.lock', ${raw})) IS NULL THEN
                CREATE TABLE ${schema}."lock" (
                    ${columns}
                );
            END IF;
            ${trigger}
            IF NOT ${hasFunction('deadlock_check', DEADLOCK_CHECK_BODY)} THEN
                CREATE OR REPLACE FUNCTION ${schema}.deadlock_check(
                    old_app TEXT,
                    new_app TEXT
                )
                RETURNS TEXT LANGUAGE PLPGSQL AS $$${DEADLOCK_CHECK_BODY}$$;
            END IF;
        END $ensure$`);
    }

    /**
     * Creates deadlocks check routine used on lock acquaintance
     *
     */
    private async createDeadlockCheck(): Promise<void> {
        await this.options.pgClient.query(`
            CREATE OR REPLACE FUNCTION ${this.schemaName}.deadlock_check(
                old_app TEXT,
                new_app TEXT
            )
            RETURNS TEXT LANGUAGE PLPGSQL AS $$${DEADLOCK_CHECK_BODY}$$
        `);
    }
}

/**
 * Matches the internal prefix {@link PgIpLock} puts on its own coordination
 * channels, so a listener can tell lock traffic apart from application
 * notifications.
 *
 * The prefix is repeated rather than nested — hence the `+` — so this strips any
 * number of levels in one pass.
 */
export const RX_LOCK_CHANNEL = new RegExp(`^(__${PgIpLock.name}__:)+`);

let timer: any;
/**
 * Performs graceful shutdown of running process releasing all instantiated
 * locks and properly destroy all their instances.
 */
async function terminate(): Promise<void> {
    let code = 0;

    if (timer) {
        clearTimeout(timer);
    }

    timer = setTimeout(() => process.exit(code), SHUTDOWN_TIMEOUT);
    code = await destroyLock();
}

/**
 * Destroys all instanced locks and returns exit code
 */
async function destroyLock(): Promise<number> {
    if (!PgIpLock.hasInstances()) {
        return 0;
    }

    try {
        await PgIpLock.destroy();

        return 0;
    } catch (err) {
        (
            (PgIpLock.hasInstances()
                ? (PgIpLock as any).instances[0].options.logger
                : console) as any
        )?.error(err);

        return 1;
    }
}

let signalsHandled = false;

// noinspection JSUnusedGlobalSymbols
/**
 * Registers SIGINT/SIGTERM/SIGABRT handlers performing graceful release of
 * all instantiated locks and process exit. Idempotent. Opt-in: importing
 * this package does not take over the process lifecycle by itself - either
 * call this function directly or construct PgPubSub with
 * `handleSignals: true`.
 */
export function enableGracefulShutdown(): void {
    if (signalsHandled) {
        return;
    }

    signalsHandled = true;
    process.on('SIGTERM', terminate);
    process.on('SIGINT', terminate);
    process.on('SIGABRT', terminate);
}
