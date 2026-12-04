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
import { describe, it, beforeEach, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import {
    createSandbox,
    spy as makeSpy,
    stub as makeStub,
    spyAssert,
} from './mocks/spy.js';
import { FakeError } from './mocks/index.js';

import { Client } from 'pg';
import {
    ACQUIRE_INTERVAL,
    enableGracefulShutdown,
    PgIpLock,
    SHUTDOWN_TIMEOUT,
} from '../src/index.js';
import { type PgClient } from '../src/types/index.js';

after(() => {
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGABRT');
    process.removeAllListeners('SIGINT');
});

/**
 * Advance the faked clock by `count` acquire intervals, letting the async work
 * each tick starts actually finish.
 *
 * WHY FAKE TIMERS. These tests used to sleep `ACQUIRE_INTERVAL * n + 5` in real
 * time and assert an exact call count. With the test build's 10ms interval that
 * gave a 5ms margin to decide the result, and it was racy in BOTH directions: a
 * loaded runner fires the interval fewer times than expected, while an overshot
 * sleep fires it more — and `calledTwice`/`calledOnce` mean exactly two and
 * exactly one. It failed in CI on 2026-08-22 with one Build run red and another
 * green on the identical commit, which is the worst kind of failure because it
 * makes the build status useless as a release gate.
 *
 * `mock.timers.tick()` is SYNCHRONOUS: it invokes the interval callback and
 * returns, but `retryAcquire()` is async, so everything after its first `await` —
 * the acquire result and the onAcquire handler — is still queued when tick()
 * returns. Draining with `setImmediate` between ticks is what lets the assertions
 * see the settled state. Only `setInterval` is faked, so `setImmediate` here is
 * the real one and genuinely yields to the microtask queue.
 */
async function tickAcquireIntervals(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
        mock.timers.tick(ACQUIRE_INTERVAL);
        await new Promise(resolve => setImmediate(resolve));
    }
}

describe('IPCLock', () => {
    let client: PgClient;
    let lock: PgIpLock;

    beforeEach(() => {
        client = new Client() as PgClient;
        lock = new PgIpLock('LockTest', {
            pgClient: client,
            logger: console,
            acquireInterval: ACQUIRE_INTERVAL,
        });
    });
    afterEach(async () => {
        await lock.destroy();
        // Safe when a test never enabled them, and guarantees one test's faked
        // clock cannot leak into the next even if it threw part-way through.
        mock.timers.reset();
    });

    it('should be a class', () => {
        assert.equal(typeof PgIpLock, 'function');
    });

    describe('constructor()', () => {
        it('should accept channel name and pg client as arguments', () => {
            assert.equal(lock.channel, `__${PgIpLock.name}__:LockTest`);
            assert.equal(lock.options.pgClient, client);
        });
    });
    describe('init()', () => {
        it('sets up in one guarded block under lockSetup ensure', async () => {
            const own = new Client() as PgClient;
            const sent: string[] = [];
            const query = own.query.bind(own);

            (own as any).query = async (text: string) => {
                sent.push(text);

                return query(text);
            };

            const ensured = new PgIpLock('LockEnsure', {
                pgClient: own,
                logger: console,
                acquireInterval: ACQUIRE_INTERVAL,
                lockSetup: 'ensure',
            });

            try {
                await ensured.init();
            } finally {
                await ensured.destroy();
            }

            const setup = sent.filter(text => /CREATE|DROP/.test(text));

            assert.equal(setup.length, 1);
            assert.match(
                setup[0],
                /^DO \$ensure\$ BEGIN\s+PERFORM pg_advisory_xact_lock/,
            );
            assert.doesNotMatch(setup[0], /DROP TRIGGER/);
        });

        it('drops and creates the trigger by default, as before', async () => {
            const own = new Client() as PgClient;
            const sent: string[] = [];
            const query = own.query.bind(own);

            (own as any).query = async (text: string) => {
                sent.push(text);

                return query(text);
            };

            const recreated = new PgIpLock('LockRecreate', {
                pgClient: own,
                logger: console,
                acquireInterval: ACQUIRE_INTERVAL,
            });

            try {
                await recreated.init();
            } finally {
                await recreated.destroy();
            }

            assert.ok(sent.some(text => /DROP TRIGGER IF EXISTS/.test(text)));
            assert.ok(
                sent.some(text => /CREATE CONSTRAINT TRIGGER/.test(text)),
            );
        });

        beforeEach(() => {
            ['createSchema', 'createLock', 'createDeadlockCheck', 'listen'].map(
                method => makeSpy(lock as any, method),
            );
        });

        it('should re-apply notify handler on re-use', async () => {
            await lock.init();
            lock.onRelease(() => {
                /**/
            });
            await lock.destroy();

            const spyOn = makeSpy(lock.options.pgClient, 'on');
            await lock.init();

            const calls = spyOn.getCalls();

            assert.equal(spyOn.called, true);
            assert.deepEqual(calls[0].args, [
                'notification',
                (lock as any).notifyHandler,
            ]);
        });
        it('should periodically re-acquire after init', async () => {
            mock.timers.enable({ apis: ['setInterval'] });

            const spyAcquire = makeSpy(lock, 'acquire');
            await lock.init();
            // Making the query throw keeps `acquired` false, so every tick is a
            // fresh retry rather than an early return — which is what makes the
            // count equal the number of intervals that fired.
            const stubAcquire = makeStub(client, 'query').throws(
                new FakeError(),
            );

            await tickAcquireIntervals(2);

            assert.equal(spyAcquire.calledTwice, true);

            await lock.destroy();
            stubAcquire.restore();
        });
    });
    describe('isAcquired()', () => {
        it('should return true if the lock is acquired', () => {
            (lock as any).acquired = true;
            assert.equal(lock.isAcquired(), true);
        });
        it('should return false if the lock is not acquired', () => {
            assert.equal(lock.isAcquired(), false);
        });
    });
    describe('acquire()', () => {
        beforeEach(() => {
            let count = 0;
            client.query = (() => {
                if (++count > 1) {
                    throw new FakeError();
                }
            }) as any;
        });

        it('should acquire lock if it is free', async () => {
            assert.equal(await lock.acquire(), true);
        });
        it('should not acquire lock if it is busy', async () => {
            await lock.acquire();
            assert.equal(await lock.acquire(), false);
        });
    });
    describe('release()', () => {
        it('should release acquired lock', async () => {
            await lock.acquire();
            await lock.release();
            assert.equal(lock.isAcquired(), false);
        });
    });
    describe('onRelease()', () => {
        it('should not allow set handler twice', () => {
            lock.onRelease(() => {
                /**/
            });
            assert.throws(() =>
                lock.onRelease(() => {
                    /**/
                }),
            );
        });
        it('should set notification event handler', () => {
            const spy = makeSpy();
            lock.onRelease(spy);
            client.emit('notification', {
                channel: `__${PgIpLock.name}__:LockTest`,
                payload: '{"a":"b"}',
            });
            assert.equal(spy.calledOnce, true);
        });
    });
    describe('onAcquire()', () => {
        it('should not allow set handler twice', () => {
            lock.onAcquire(() => {
                /**/
            });
            assert.throws(() =>
                lock.onAcquire(() => {
                    /**/
                }),
            );
        });
        it('should call the handler when the retry timer takes over', async () => {
            mock.timers.enable({ apis: ['setInterval'] });

            const spy = makeSpy();
            lock.onAcquire(spy);
            await lock.init();

            await tickAcquireIntervals(2);

            assert.equal(spy.called, true);
            assert.deepEqual(spy.getCalls()[0].args, ['LockTest']);
        });
        it('should not call the handler on a direct acquire', async () => {
            const spy = makeSpy();
            lock.onAcquire(spy);

            assert.equal(await lock.acquire(), true);
            assert.equal(spy.called, false);
        });
        it('should call the handler only once per takeover', async () => {
            mock.timers.enable({ apis: ['setInterval'] });

            const spy = makeSpy();
            lock.onAcquire(spy);
            await lock.init();

            // Four intervals, and the handler must still have fired once: the
            // first tick acquires, and every tick after it returns early on
            // `acquired`. Four is the point of the test, so it is ticked four
            // times rather than trusted to a sleep long enough to cover them.
            await tickAcquireIntervals(4);

            assert.equal(spy.calledOnce, true);
        });
    });
    describe('Shutdown', () => {
        // signal handling is opt-in since 3.0.0
        enableGracefulShutdown();

        let sandbox: ReturnType<typeof createSandbox>;
        let destroy: any;
        let exit: any;

        beforeEach(() => {
            sandbox = createSandbox();
            destroy = sandbox.stub(PgIpLock, 'destroy').resolves();
            exit = sandbox.stub(process, 'exit');
        });
        afterEach(() => sandbox.restore());

        // signal delivery is asynchronous: a ref'd keep-alive timer stops
        // node:test (Node 22) from resolving the event loop and cancelling
        // the test before the signal handler runs
        const onSignal = (
            SIGNAL: string,
            done: (err?: Error) => void,
            handler: (finish: (err?: Error) => void) => void,
        ) => {
            const keepAlive = setTimeout(
                () => finish(new Error(`timed out waiting for ${SIGNAL}`)),
                10000,
            );
            const finish = (err?: Error) => {
                clearTimeout(keepAlive);
                done(err);
            };

            process.once(SIGNAL as any, () => handler(finish));
            process.kill(process.pid, SIGNAL);
        };

        ['SIGINT', 'SIGTERM', 'SIGABRT'].forEach(SIGNAL => {
            describe(`gracefully on ${SIGNAL}`, () => {
                it(`should release lock`, (_: unknown, done: (
                    err?: Error,
                ) => void) => {
                    onSignal(SIGNAL, done, finish => {
                        try {
                            spyAssert.calledOnce(destroy);
                        } catch (err) {
                            return finish(err as Error);
                        }

                        // drain the scheduled exit timer into the stubbed
                        // process.exit before the sandbox is restored
                        setTimeout(finish, SHUTDOWN_TIMEOUT + 30);
                    });
                });
                it('should exit after timeout', (_: unknown, done: (
                    err?: Error,
                ) => void) => {
                    onSignal(SIGNAL, done, finish => {
                        try {
                            spyAssert.notCalled(exit);
                        } catch (err) {
                            return finish(err as Error);
                        }

                        setTimeout(() => {
                            try {
                                spyAssert.calledWith(exit, 0);
                                finish();
                            } catch (err) {
                                finish(err as Error);
                            }
                        }, SHUTDOWN_TIMEOUT + 30);
                    });
                });
                it(`should exit with error code`, (_: unknown, done: (
                    err?: Error,
                ) => void) => {
                    destroy.restore();
                    sandbox.stub(lock, 'destroy').rejects(new FakeError());
                    onSignal(SIGNAL, done, finish => {
                        try {
                            spyAssert.notCalled(exit);
                        } catch (err) {
                            return finish(err as Error);
                        }

                        setTimeout(() => {
                            try {
                                spyAssert.calledWith(exit, 1);
                                finish();
                            } catch (err) {
                                finish(err as Error);
                            }
                        }, SHUTDOWN_TIMEOUT + 30);
                    });
                });
            });
        });
    });
});
