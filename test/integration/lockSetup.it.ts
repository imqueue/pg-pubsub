/*!
 * I'm Queue Software Project
 * Copyright (C) 2026  imqueue.com <support@imqueue.com>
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
/**
 * How the lock sets itself up on start, against a real PostgreSQL server:
 *   PG_TEST_DSN=postgres://user:pass@host:5432/db npm run test:integration
 * Needs a superuser for the event trigger that counts DDL commands.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { type AnyJson, PgIpLock, PgPubSub } from '../../src/index.js';

const DSN =
    process.env.PG_TEST_DSN ||
    'postgres://postgres:postgres@localhost:5432/postgres';
const ROUNDS = Number(process.env.LOCK_SETUP_ROUNDS) || 50;

type Mode = 'recreate' | 'ensure';

/** Counts what the library logs as an error */
const counting = () => {
    const seen = { errors: 0 };
    const logger = {
        log: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => void seen.errors++,
    };

    return { seen, logger };
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function makePubSub(lockSetup: Mode, logger: object): PgPubSub {
    return new PgPubSub(
        {
            connectionString: DSN,
            singleListener: true,
            retryDelay: 200,
            retryLimit: 20,
            acquireInterval: 300,
            lockSetup,
        } as any,
        logger as any,
    );
}

describe('integration: lockSetup', () => {
    let admin: Client;

    const deadlocks = async (): Promise<number> => {
        await sleep(1200);
        await admin.query('SELECT pg_stat_clear_snapshot()');

        const { rows } = await admin.query(
            'SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()',
        );

        return Number(rows[0].deadlocks);
    };

    const ddlSeen = async (): Promise<string[]> => {
        const { rows } = await admin.query(
            'SELECT tag FROM public.lock_setup_ddl ORDER BY n',
        );

        return rows.map(row => row.tag);
    };

    /** Two copies starting on the same channel at once */
    const startTogether = async (mode: Mode, channel: string) => {
        const { seen, logger } = counting();
        const copies = [makePubSub(mode, logger), makePubSub(mode, logger)];

        try {
            await Promise.all(copies.map(copy => copy.connect()));
            await Promise.all(copies.map(copy => copy.listen(channel)));
        } finally {
            await Promise.all(copies.map(copy => copy.destroy()));
        }

        return seen.errors;
    };

    before(async () => {
        admin = new Client({ connectionString: DSN });
        await admin.connect();
        await admin.query('DROP SCHEMA IF EXISTS pgip_lock CASCADE');
        await admin.query('DROP SCHEMA IF EXISTS pgip_lock_unique CASCADE');
        await admin.query(`
            CREATE TABLE IF NOT EXISTS public.lock_setup_ddl (
                n BIGSERIAL PRIMARY KEY,
                tag TEXT NOT NULL
            );
            CREATE OR REPLACE FUNCTION public.lock_setup_ddl_seen()
            RETURNS event_trigger LANGUAGE plpgsql AS $$
            BEGIN INSERT INTO public.lock_setup_ddl (tag) VALUES (TG_TAG); END;
            $$;
            DROP EVENT TRIGGER IF EXISTS lock_setup_ddl_seen;
            CREATE EVENT TRIGGER lock_setup_ddl_seen ON ddl_command_start
                EXECUTE FUNCTION public.lock_setup_ddl_seen();
        `);
    });

    after(async () => {
        await admin.query('DROP EVENT TRIGGER IF EXISTS lock_setup_ddl_seen');
        await admin.query(
            'DROP FUNCTION IF EXISTS public.lock_setup_ddl_seen()',
        );
        await admin.query('DROP TABLE IF EXISTS public.lock_setup_ddl');
        await admin.end();
    });

    it('sets everything up from nothing under ensure, and it works', async () => {
        const { logger } = counting();
        const first = makePubSub('ensure', logger);
        const second = makePubSub('ensure', logger);
        const heard: AnyJson[] = [];

        try {
            await first.connect();
            await first.listen('lock_setup_works');
            first.channels.on('lock_setup_works', payload => {
                heard.push(payload);
            });
            await second.connect();
            await second.listen('lock_setup_works');
            await second.notify('lock_setup_works', { n: 1 });

            const until = Date.now() + 5000;

            while (!heard.length && Date.now() < until) {
                await sleep(50);
            }

            assert.deepEqual(heard, [{ n: 1 }]);
            assert.ok(first.isActive('lock_setup_works'));
            assert.equal(second.isActive('lock_setup_works'), false);

            // the release trigger hands the channel over when its holder goes
            await first.destroy();

            const handover = Date.now() + 5000;

            while (
                !second.isActive('lock_setup_works') &&
                Date.now() < handover
            ) {
                await sleep(50);
            }

            assert.ok(second.isActive('lock_setup_works'), 'handed over');
        } finally {
            await Promise.all([first.destroy(), second.destroy()]);
        }

        const { rows } = await admin.query(`
            SELECT tgname FROM pg_trigger
            WHERE tgrelid = 'pgip_lock.lock'::regclass
                AND tgname = 'notify_release_lock_trigger'
        `);

        assert.equal(rows.length, 1);
    });

    it('runs no DDL on a start where everything exists, under ensure', async () => {
        await startTogether('ensure', 'lock_setup_warm');
        await admin.query('TRUNCATE public.lock_setup_ddl');
        await startTogether('ensure', 'lock_setup_warm');

        assert.deepEqual(await ddlSeen(), []);

        await startTogether('recreate', 'lock_setup_warm');

        const recreate = await ddlSeen();

        assert.ok(recreate.includes('DROP TRIGGER'), recreate.join(', '));
    });

    it('sets up a unique lock under ensure, without the release trigger', async () => {
        const client: any = new Client({ connectionString: DSN });

        await client.connect();
        client.appName = 'lock-setup-unique';

        const { logger } = counting();
        const lock = new PgIpLock(
            'lock_setup_unique',
            {
                pgClient: client,
                logger,
                acquireInterval: 300,
                lockSetup: 'ensure',
            },
            'some-key',
        );

        try {
            await lock.init();
            assert.ok(await lock.acquire());
        } finally {
            await lock.destroy();
            await client.end();
        }

        const { rows } = await admin.query(`
            SELECT
                (SELECT count(*) FROM pg_attribute
                    WHERE attrelid = 'pgip_lock_unique.lock'::regclass
                        AND attname = 'created_at') AS created_at,
                (SELECT count(*) FROM pg_trigger
                    WHERE tgrelid = 'pgip_lock_unique.lock'::regclass
                        AND tgname = 'notify_release_lock_trigger') AS triggers
        `);

        assert.deepEqual(rows[0], { created_at: '1', triggers: '0' });
    });

    for (const mode of ['recreate', 'ensure'] as const) {
        it(`counts deadlocks over ${ROUNDS} starts together, ${mode}`, async () => {
            const before = await deadlocks();
            let errors = 0;

            for (let round = 0; round < ROUNDS; round++) {
                errors += await startTogether(mode, `lock_setup_${round}`);
            }

            const found = (await deadlocks()) - before;

            console.info(
                `${mode}: ${found} deadlocks in ${ROUNDS} rounds of two ` +
                    `copies starting together, ${errors} errors logged`,
            );

            if (mode === 'ensure') {
                assert.equal(found, 0);
                assert.equal(errors, 0);
            }
        });
    }
});
