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
import { Client, type ClientConfig } from 'pg';
import {
    ACQUIRE_INTERVAL,
    EXECUTION_LOCK,
    IS_ONE_PROCESS,
    RETRY_DELAY,
    RETRY_DELAY_MAX,
    RETRY_LIMIT,
} from '../constants.js';

/**
 * Options accepted as option argument of PgPubSub constructor.
 * It extends `pg.ClientConfig` options, mostly because it is used to
 * construct PostgreSQL database connection, adding more properties required
 * to configure PgPubSub objects behavior.
 */
export interface PgPubSubOptions extends ClientConfig {
    /**
     * Existing PostgreSQL client connection (optional). Can be passed if
     * there is a need to re-use existing db connection from external code.
     * Otherwise it is required to bypass correct options to instantiate
     * new `pg.Client` connection properly.
     *
     */
    pgClient?: Client;

    /**
     * Delay in milliseconds before the first re-connection attempt. Each
     * further failed attempt doubles it, up to `retryDelayMax`; a successful
     * connection starts it over. By default is set to `100ms`.
     *
     */
    retryDelay: number;

    /**
     * Longest delay in milliseconds between re-connection attempts, which the
     * doubling delay grows to and then stays at while the database stays
     * unreachable. By default is set to `10000ms` (`10sec`).
     *
     */
    retryDelayMax: number;

    /**
     * Specifies maximum number of re-connection retries to process, before
     * connection would be treated as broken (disconnected). By default
     * is set to infinite number of retries.
     *
     */
    retryLimit: number;

    /**
     * Time interval in milliseconds before `LISTEN` clients would re-try to
     * acquire channel locks. It works from one hand as connection keep-alive
     * periodical pings, from other hand adds additional level of reliability
     * for the cases when connection, which holds the lock has been suddenly
     * disconnected in a silent manner.
     *
     * By default is set to `30000ms` (`30sec`). Please, assume this value
     * should be selected for a particular system with care of often acquire
     * lock hits and overall infrastructure reliability.
     *
     */
    acquireInterval: number;

    /**
     * Boolean flag, which turns off/on single listener mode. By default is
     * set to true, so instantiated PgPubSub connections will act using
     * inter-process locking mechanism.
     *
     */
    singleListener: boolean;

    /**
     * If set to true, self emitted messages (those which were sent using
     * `NOTIFY` on the same connection) will be filtered on this connection.
     * By default is false - means that connection will `LISTEN` to the
     * messages, which were notified on the same connection.
     *
     */
    filtered: boolean;

    /**
     * If set to true, all instances become listeners but only instance is an
     * executor which still implements inter-process locking mechanism.
     *
     */
    executionLock: boolean;

    /**
     * If set to true, the package registers SIGINT/SIGTERM/SIGABRT handlers
     * performing graceful locks release and process exit. Default is false:
     * a library must not take over process lifecycle unless asked to.
     *
     */
    handleSignals: boolean;

    /**
     * How a lock sets up its table, functions and trigger on start.
     *
     * - `'recreate'`, the default: as before, the trigger is dropped and
     *   created again on every start. Two processes starting at the same
     *   moment can deadlock on it (`40P01`) and retry.
     * - `'ensure'`: one transaction that first takes an advisory lock on the
     *   lock table's name, then creates only what is missing (a function
     *   only when its body differs). Processes starting together wait for
     *   each other instead of deadlocking, and once everything exists a start
     *   runs no DDL at all.
     *
     * A process on `'recreate'` beside one on `'ensure'` can still deadlock
     * while both are starting; two on `'ensure'` cannot.
     */
    lockSetup?: 'recreate' | 'ensure';
}

/**
 * Hard-coded pre-set of PgPubSubOptions
 *
 * @see PgPubSubOptions
 */
export const DefaultOptions: PgPubSubOptions = Object.freeze({
    retryLimit: RETRY_LIMIT,
    retryDelay: RETRY_DELAY,
    retryDelayMax: RETRY_DELAY_MAX,
    singleListener: IS_ONE_PROCESS,
    acquireInterval: ACQUIRE_INTERVAL,
    filtered: false,
    executionLock: EXECUTION_LOCK,
    handleSignals: false,
    lockSetup: 'recreate',
});
