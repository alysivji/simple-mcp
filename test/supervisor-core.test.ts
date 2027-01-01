import { describe, expect, it } from "vitest";
import {
  type CoreConfig,
  type CoreState,
  combinedTrackedProcesses,
  type Effect,
  formatTransition,
  initialState,
  type Msg,
  serverState,
  step,
} from "../src/proxy/mcp-server-actor-core.js";

const config: CoreConfig = {
  serverName: "fx",
  defaultProfile: "a",
  profiles: {
    a: { agentSelectable: true },
    b: { agentSelectable: true },
    mine: { agentSelectable: false },
  },
};

/** Feed messages one at a time, like the runtime's mailbox does. */
function actor(cfg: CoreConfig = config) {
  let state: CoreState = initialState(cfg);
  let now = 10_000;
  return {
    send(...msgs: Msg[]): Effect[] {
      const all: Effect[] = [];
      for (const msg of msgs) {
        const [next, fx] = step(state, msg, cfg, { now });
        state = next;
        all.push(...fx);
      }
      return all.filter((e) => e.type !== "log");
    },
    advance(ms: number) {
      now += ms;
    },
    get state() {
      return state;
    },
  };
}

/** Effects other than idle-timer bookkeeping, for compact assertions. */
const main = (fx: Effect[]) =>
  fx.filter((e) => e.type !== "clearIdleTimer" && e.type !== "setIdleTimer");

describe("supervisor core", () => {
  it("lazy-starts on the first call and shares one start across concurrent calls", () => {
    const a = actor();
    expect(main(a.send({ type: "call", id: "c1" }, { type: "call", id: "c2" }))).toEqual([
      { type: "spawn", gen: 1, profile: "a" },
    ]);
    expect(serverState(a.state)).toBe("starting");
    expect(main(a.send({ type: "started", gen: 1 }))).toEqual([
      { type: "forward", id: "c1", gen: 1 },
      { type: "forward", id: "c2", gen: 1 },
    ]);
    expect(serverState(a.state)).toBe("ready");
  });

  it("fails in-flight calls on crash, backs off, then restarts with a new gen", () => {
    const a = actor();
    a.send({ type: "call", id: "c1" }, { type: "started", gen: 1 });
    expect(main(a.send({ type: "exited", gen: 1, reason: "boom" }))).toEqual([
      { type: "reject", id: "c1", error: 'Upstream "fx" (a) crashed: boom' },
      { type: "terminate", gen: 1 },
    ]);
    expect(serverState(a.state)).toBe("failed");
    expect(a.state.restarts).toBe(1);

    expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
      { type: "reject", id: "c2", error: "fx is restarting, retry in 1s" },
    ]);
    a.send({ type: "terminated", gen: 1 }); // crashed tree reaped
    a.advance(500);
    expect(main(a.send({ type: "call", id: "c3" }))).toEqual([
      { type: "spawn", gen: 2, profile: "a" },
    ]);
  });

  it("doubles the backoff on consecutive failures and resets after a successful call", () => {
    const a = actor();
    a.send({ type: "call", id: "c1" }, { type: "startFailed", gen: 1, error: "e" });
    expect(a.state.retryAt).toBe(10_500);
    a.advance(500);
    a.send({ type: "call", id: "c2" }, { type: "startFailed", gen: 2, error: "e" });
    expect(a.state.retryAt).toBe(11_500);
    a.advance(1000);
    a.send(
      { type: "call", id: "c3" },
      { type: "started", gen: 3 },
      { type: "callDone", gen: 3, id: "c3", ok: true },
    );
    expect(a.state.consecutiveFailures).toBe(0);
    expect(a.state.retryAt).toBeNull();
  });

  it("switches while running: start new, then retire old once its calls drain", () => {
    const a = actor();
    a.send({ type: "call", id: "c1" }, { type: "started", gen: 1 });
    expect(main(a.send({ type: "switch", id: "s1", profile: "b" }))).toEqual([
      { type: "spawn", gen: 2, profile: "b" },
    ]);
    // Calls during the switch still go to the old upstream.
    expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
      { type: "forward", id: "c2", gen: 1 },
    ]);
    expect(main(a.send({ type: "started", gen: 2 }))).toEqual([
      { type: "resolve", id: "s1", value: { from: "a", to: "b" } },
    ]);
    expect(a.state.upstreams[1]?.status).toBe("retiring");
    a.send({ type: "callDone", gen: 1, id: "c1", ok: true });
    expect(main(a.send({ type: "callDone", gen: 1, id: "c2", ok: true }))).toEqual([
      { type: "terminate", gen: 1 },
    ]);
  });

  it("keeps the old profile when the switch target fails to start", () => {
    const a = actor();
    a.send(
      { type: "call", id: "c1" },
      { type: "started", gen: 1 },
      { type: "switch", id: "s1", profile: "b" },
    );
    expect(main(a.send({ type: "startFailed", gen: 2, error: "nope" }))).toEqual([
      { type: "reject", id: "s1", error: "nope" },
    ]);
    expect(a.state.active).toBe("a");
    expect(a.state.current).toBe(1);
  });

  it("switches lazily when stopped, and enforces agentSelectable", () => {
    const a = actor();
    expect(main(a.send({ type: "switch", id: "s1", profile: "mine", fromAgent: true }))).toEqual([
      { type: "reject", id: "s1", error: 'Profile "mine" on server "fx" is not agent-selectable' },
    ]);
    expect(main(a.send({ type: "switch", id: "s2", profile: "b" }))).toEqual([
      { type: "resolve", id: "s2", value: { from: "a", to: "b" } },
    ]);
    expect(main(a.send({ type: "call", id: "c1" }))).toEqual([
      { type: "spawn", gen: 1, profile: "b" },
    ]);
  });

  it("queues a switch requested during a lazy start until the start settles", () => {
    const a = actor();
    a.send({ type: "call", id: "c1" });
    expect(main(a.send({ type: "switch", id: "s1", profile: "b" }))).toEqual([]);
    expect(main(a.send({ type: "started", gen: 1 }))).toEqual([
      { type: "forward", id: "c1", gen: 1 },
      { type: "spawn", gen: 2, profile: "b" },
    ]);
  });

  it("stops an idle upstream and cold-starts on the next call", () => {
    const a = actor({ ...config, idleTimeoutMs: 1000 });
    const fx = a.send(
      { type: "call", id: "c1" },
      { type: "started", gen: 1 },
      { type: "callDone", gen: 1, id: "c1", ok: true },
    );
    expect(fx).toContainEqual({ type: "setIdleTimer", gen: 1, ms: 1000 });
    expect(main(a.send({ type: "idleTimeout", gen: 1 }))).toEqual([{ type: "terminate", gen: 1 }]);
    a.send({ type: "terminated", gen: 1 });
    expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
      { type: "spawn", gen: 2, profile: "a" },
    ]);
  });

  it("waits for an old copy of the same profile to exit before starting a new one", () => {
    const a = actor({ ...config, idleTimeoutMs: 1000 });
    a.send(
      { type: "call", id: "c1" },
      { type: "started", gen: 1 },
      { type: "callDone", gen: 1, id: "c1", ok: true },
    );
    a.send({ type: "idleTimeout", gen: 1 }); // gen 1 is terminating
    expect(main(a.send({ type: "call", id: "c2" }))).toEqual([]); // held
    expect(serverState(a.state)).toBe("starting");
    expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([
      { type: "spawn", gen: 2, profile: "a" },
    ]);
  });

  it("does not hold a start for a different profile that is still terminating", () => {
    const a = actor({ ...config, idleTimeoutMs: 1000 });
    a.send(
      { type: "call", id: "c1" },
      { type: "started", gen: 1 },
      { type: "callDone", gen: 1, id: "c1", ok: true },
    );
    a.send({ type: "idleTimeout", gen: 1 }, { type: "switch", id: "s1", profile: "b" });
    expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
      { type: "spawn", gen: 2, profile: "b" },
    ]);
  });

  it("ignores a stale idle timeout from a replaced upstream", () => {
    const a = actor({ ...config, idleTimeoutMs: 1000 });
    a.send(
      { type: "call", id: "c1" },
      { type: "started", gen: 1 },
      { type: "callDone", gen: 1, id: "c1", ok: true },
    );
    a.send({ type: "switch", id: "s1", profile: "b" }, { type: "started", gen: 2 });
    expect(main(a.send({ type: "idleTimeout", gen: 1 }))).toEqual([]);
    expect(a.state.current).toBe(2);
  });

  describe("races (see test/supervisor-races.test.ts)", () => {
    it("close() during a switch terminates the new upstream when it finishes starting", () => {
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
      );
      a.send({ type: "switch", id: "s1", profile: "b" });

      expect(main(a.send({ type: "close", id: "x" }))).toEqual([
        { type: "reject", id: "s1", error: 'Server "fx" is closed' },
        { type: "terminate", gen: 1 },
      ]);
      expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([]); // gen 2 still starting

      // The late `started` from the switch target: terminate, don't adopt.
      expect(main(a.send({ type: "started", gen: 2 }))).toEqual([{ type: "terminate", gen: 2 }]);
      expect(serverState(a.state)).toBe("stopping");
      expect(main(a.send({ type: "terminated", gen: 2 }))).toEqual([
        { type: "resolve", id: "x", value: undefined },
      ]);
      expect(serverState(a.state)).toBe("stopped");
    });

    it("rejects a switch after close()", () => {
      const a = actor();
      a.send({ type: "close", id: "x" });
      expect(main(a.send({ type: "switch", id: "s1", profile: "b" }))).toEqual([
        { type: "reject", id: "s1", error: 'Server "fx" is closed' },
      ]);
      expect(a.state.active).toBe("a");
    });

    it("close() during a lazy start rejects queued calls and terminates the upstream once started", () => {
      const a = actor();
      a.send({ type: "call", id: "c1" });
      expect(main(a.send({ type: "close", id: "x" }))).toEqual([
        { type: "reject", id: "c1", error: 'Server "fx" is closed' },
      ]);
      expect(main(a.send({ type: "started", gen: 1 }))).toEqual([{ type: "terminate", gen: 1 }]);
      expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([
        { type: "resolve", id: "x", value: undefined },
      ]);
    });

    it("a crash during a switch fails the old upstream's calls but the switch still completes", () => {
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "switch", id: "s1", profile: "b" },
      );
      expect(main(a.send({ type: "exited", gen: 1, reason: "boom" }))).toEqual([
        { type: "reject", id: "c1", error: 'Upstream "fx" (a) crashed: boom' },
        { type: "terminate", gen: 1 },
      ]);
      expect(main(a.send({ type: "started", gen: 2 }))).toEqual([
        { type: "resolve", id: "s1", value: { from: "a", to: "b" } },
      ]);
      expect(serverState(a.state)).toBe("ready");
    });

    it("a late callDone after a crash already rejected the call is ignored", () => {
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "exited", gen: 1, reason: "boom" },
      );
      expect(a.send({ type: "callDone", gen: 1, id: "c1", ok: true })).toEqual([]);
      expect(a.state.consecutiveFailures).toBe(1); // a stale success doesn't reset backoff
    });
  });

  describe("configChanged", () => {
    it("updates config while stopped without spawning and clears backoff when active changed", () => {
      const a = actor();
      a.send({ type: "call", id: "c1" }, { type: "startFailed", gen: 1, error: "bad" });
      expect(serverState(a.state)).toBe("failed");

      // Unchanged active profile keeps backoff.
      expect(
        main(a.send({ type: "configChanged", id: "cfg1", config, changedProfiles: ["b"] })),
      ).toEqual([{ type: "resolve", id: "cfg1", value: { restarted: false } }]);
      expect(serverState(a.state)).toBe("failed");

      // Changed active profile clears backoff without spawning immediately.
      expect(
        main(a.send({ type: "configChanged", id: "cfg2", config, changedProfiles: ["a"] })),
      ).toEqual([{ type: "resolve", id: "cfg2", value: { restarted: false } }]);
      expect(serverState(a.state)).toBe("stopped");
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
        { type: "spawn", gen: 2, profile: "a" },
      ]);
    });

    it("keeps a running upstream untouched when its active profile did not change", () => {
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
      );

      expect(
        main(a.send({ type: "configChanged", id: "cfg1", config, changedProfiles: ["b"] })),
      ).toEqual([{ type: "resolve", id: "cfg1", value: { restarted: false } }]);
      expect(a.state.current).toBe(1);
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
        { type: "forward", id: "c2", gen: 1 },
      ]);
    });

    it("terminates an idle running upstream when active changed and spawns on next call", () => {
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
      );

      expect(
        main(a.send({ type: "configChanged", id: "cfg1", config, changedProfiles: ["a"] })),
      ).toEqual([
        { type: "terminate", gen: 1 },
        { type: "resolve", id: "cfg1", value: { restarted: true } },
      ]);
      expect(a.state.current).toBeNull();

      // Next call waits for old gen 1 to terminate before spawning gen 2.
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([]);
      expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([
        { type: "spawn", gen: 2, profile: "a" },
      ]);
      expect(main(a.send({ type: "started", gen: 2 }))).toEqual([
        { type: "forward", id: "c2", gen: 2 },
      ]);
    });

    it("retires a running upstream with calls in progress so they finish before the new copy starts", () => {
      const a = actor();
      a.send({ type: "call", id: "c1" }, { type: "started", gen: 1 });

      expect(
        main(a.send({ type: "configChanged", id: "cfg1", config, changedProfiles: ["a"] })),
      ).toEqual([{ type: "resolve", id: "cfg1", value: { restarted: true } }]);
      expect(a.state.current).toBeNull();
      expect(a.state.upstreams[1]?.status).toBe("retiring");

      // New call arriving while c1 is still in flight defers spawn until gen 1 terminates.
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([]);
      expect(main(a.send({ type: "callDone", gen: 1, id: "c1", ok: true }))).toEqual([
        { type: "terminate", gen: 1 },
      ]);
      expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([
        { type: "spawn", gen: 2, profile: "a" },
      ]);
      expect(main(a.send({ type: "started", gen: 2 }))).toEqual([
        { type: "forward", id: "c2", gen: 2 },
      ]);
    });

    it("handles config change while a lazy start is in progress", () => {
      const a = actor();
      a.send({ type: "call", id: "c1" }); // spawns gen 1

      expect(
        main(a.send({ type: "configChanged", id: "cfg1", config, changedProfiles: ["a"] })),
      ).toEqual([
        { type: "spawn", gen: 2, profile: "a" },
        { type: "resolve", id: "cfg1", value: { restarted: true } },
      ]);

      // Stale gen 1 finishes starting -> terminated immediately without forwarding c1.
      expect(main(a.send({ type: "started", gen: 1 }))).toEqual([{ type: "terminate", gen: 1 }]);
      expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([]);

      // Fresh gen 2 finishes starting -> forwards c1.
      expect(main(a.send({ type: "started", gen: 2 }))).toEqual([
        { type: "forward", id: "c1", gen: 2 },
      ]);
    });

    it("handles config change while switching: re-spawns changed target and rejects removed target", () => {
      // Case 1: target profile settings changed
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
        { type: "switch", id: "s1", profile: "b" }, // spawns gen 2
      );
      expect(
        main(a.send({ type: "configChanged", id: "cfg1", config, changedProfiles: ["b"] })),
      ).toEqual([
        { type: "spawn", gen: 3, profile: "b" },
        { type: "resolve", id: "cfg1", value: { restarted: true } },
      ]);
      expect(main(a.send({ type: "started", gen: 2 }))).toEqual([{ type: "terminate", gen: 2 }]);
      expect(main(a.send({ type: "started", gen: 3 }))).toEqual([
        { type: "terminate", gen: 1 },
        { type: "resolve", id: "s1", value: { from: "a", to: "b" } },
      ]);

      // Case 2: target profile removed
      const b = actor();
      b.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
        { type: "switch", id: "s1", profile: "b" }, // spawns gen 2
      );
      const withoutB: CoreConfig = {
        serverName: "fx",
        defaultProfile: "a",
        profiles: { a: { agentSelectable: true } },
      };
      expect(
        main(b.send({ type: "configChanged", id: "cfg2", config: withoutB, changedProfiles: [] })),
      ).toEqual([
        { type: "reject", id: "s1", error: 'Profile "b" was removed in config reload' },
        { type: "resolve", id: "cfg2", value: { restarted: false } },
      ]);
      expect(main(b.send({ type: "started", gen: 2 }))).toEqual([{ type: "terminate", gen: 2 }]);
    });

    it("falls back to default profile when the active profile is removed", () => {
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
        { type: "switch", id: "s1", profile: "b" },
        { type: "started", gen: 2 },
        { type: "terminated", gen: 1 },
      );
      expect(a.state.active).toBe("b");

      const withoutB: CoreConfig = {
        serverName: "fx",
        defaultProfile: "a",
        profiles: { a: { agentSelectable: true } },
      };
      expect(
        main(a.send({ type: "configChanged", id: "cfg1", config: withoutB, changedProfiles: [] })),
      ).toEqual([
        { type: "terminate", gen: 2 },
        {
          type: "resolve",
          id: "cfg1",
          value: { restarted: true, profileFallback: { from: "b", to: "a" } },
        },
      ]);
      expect(a.state.active).toBe("a");
    });

    it("returns an error when new settings fail to start instead of falling back to old settings", () => {
      const a = actor();
      a.send(
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
      );
      a.send(
        { type: "configChanged", id: "cfg1", config, changedProfiles: ["a"] },
        { type: "terminated", gen: 1 },
      );
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
        { type: "spawn", gen: 2, profile: "a" },
      ]);
      expect(main(a.send({ type: "startFailed", gen: 2, error: "bad new settings" }))).toEqual([
        { type: "reject", id: "c2", error: "bad new settings" },
      ]);
      expect(a.state.current).toBeNull();
      expect(serverState(a.state)).toBe("failed");
    });

    it("cleans up cleanly when a server is removed (closed) while retiring or running", () => {
      const a = actor();
      a.send({ type: "call", id: "c1" }, { type: "started", gen: 1 });
      a.send({ type: "configChanged", id: "cfg1", config, changedProfiles: ["a"] });
      expect(a.state.upstreams[1]?.status).toBe("retiring");

      expect(main(a.send({ type: "close", id: "x" }))).toEqual([{ type: "terminate", gen: 1 }]);
      expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([
        { type: "resolve", id: "x", value: undefined },
      ]);
    });
  });

  describe("runtime setting overrides", () => {
    const cfgWithSettings: CoreConfig = {
      ...config,
      settingKeys: ["port", "mode"],
    };

    it("stores overrides lazily when stopped and skips restart when launchChanged is false", () => {
      const a = actor(cfgWithSettings);
      expect(
        main(a.send({ type: "switch", id: "cfg1", overridesPatch: { port: "4000" } })),
      ).toEqual([
        {
          type: "resolve",
          id: "cfg1",
          value: { from: "a", to: "a", restarted: false, changedSettings: ["port"] },
        },
      ]);
      expect(serverState(a.state)).toBe("stopped");
      expect(a.state.overrides).toEqual({ port: "4000" });

      // Start the upstream, then apply a no-op override (launchChanged: false).
      expect(main(a.send({ type: "call", id: "c1" }))).toEqual([
        { type: "spawn", gen: 1, profile: "a", overrides: { port: "4000" } },
      ]);
      a.send({ type: "started", gen: 1 }, { type: "callDone", gen: 1, id: "c1", ok: true });

      expect(
        main(
          a.send({
            type: "switch",
            id: "cfg2",
            overridesPatch: { mode: "safe" },
            launchChanged: false,
          }),
        ),
      ).toEqual([
        {
          type: "resolve",
          id: "cfg2",
          value: {
            from: "a",
            to: "a",
            restarted: false,
            changedSettings: ["mode"],
          },
        },
      ]);
      expect(a.state.current).toBe(1);
    });

    it("rolls back overrides when reconfigure fails to start and queues concurrent updates", () => {
      const a = actor(cfgWithSettings);
      a.send(
        { type: "switch", id: "init", overridesPatch: { port: "3000" } },
        { type: "call", id: "c1" },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
      );

      // Start a reconfigure to port 9999 and queue a second reconfigure while the first is in flight.
      expect(
        main(
          a.send({
            type: "switch",
            id: "cfg1",
            overridesPatch: { port: "9999" },
            launchChanged: true,
          }),
        ),
      ).toEqual([{ type: "spawn", gen: 2, profile: "a", overrides: { port: "9999" } }]);

      expect(
        main(
          a.send({
            type: "switch",
            id: "cfg2",
            overridesPatch: { mode: "safe" },
            launchChanged: true,
          }),
        ),
      ).toEqual([]);

      // First reconfigure fails -> rolls back to port 3000, then drains cfg2 using port 3000 + mode safe!
      expect(main(a.send({ type: "startFailed", gen: 2, error: "port in use" }))).toEqual([
        { type: "reject", id: "cfg1", error: "port in use" },
        { type: "spawn", gen: 3, profile: "a", overrides: { port: "3000", mode: "safe" } },
      ]);
      expect(a.state.current).toBe(1);
      expect(a.state.overrides).toEqual({ port: "3000" });

      // Second reconfigure succeeds -> commits port 3000 + mode safe and terminates gen 1.
      expect(main(a.send({ type: "started", gen: 3 }))).toEqual([
        { type: "terminate", gen: 1 },
        {
          type: "resolve",
          id: "cfg2",
          value: {
            from: "a",
            to: "a",
            restarted: true,
            changedSettings: ["mode"],
          },
        },
      ]);
      expect(a.state.overrides).toEqual({ port: "3000", mode: "safe" });
    });

    it("prunes overrides for settings removed by configChanged", () => {
      const a = actor(cfgWithSettings);
      a.send({ type: "switch", id: "cfg1", overridesPatch: { port: "4000", mode: "safe" } });
      expect(a.state.overrides).toEqual({ port: "4000", mode: "safe" });

      const onlyPort: CoreConfig = { ...config, settingKeys: ["port"] };
      a.send({ type: "configChanged", id: "reload1", config: onlyPort, changedProfiles: [] });
      expect(a.state.overrides).toEqual({ port: "4000" });
    });
  });

  describe("remote connectionLost on callDone", () => {
    it("marks the upstream down without retrying the failed call and reconnects on the next call", () => {
      const a = actor();
      // Start and become ready on gen 1.
      expect(main(a.send({ type: "call", id: "c1" }))).toEqual([
        { type: "spawn", gen: 1, profile: "a" },
      ]);
      expect(main(a.send({ type: "started", gen: 1 }))).toEqual([
        { type: "forward", id: "c1", gen: 1 },
      ]);
      expect(serverState(a.state)).toBe("ready");

      // Call fails with connectionLost (e.g. dropped HTTP connection or 404 expired session).
      const fx = a.send({
        type: "callDone",
        gen: 1,
        id: "c1",
        ok: false,
        connectionLost: "session expired (404)",
      });
      expect(main(fx)).toEqual([{ type: "terminate", gen: 1 }]);
      expect(a.state.current).toBeNull();
      expect(serverState(a.state)).toBe("failed");

      // Termination finishes.
      a.send({ type: "terminated", gen: 1 });

      // Next call after backoff spawns gen 2 (c1 was never retried).
      a.advance(1000);
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
        { type: "spawn", gen: 2, profile: "a" },
      ]);
      expect(main(a.send({ type: "started", gen: 2 }))).toEqual([
        { type: "forward", id: "c2", gen: 2 },
      ]);
      expect(a.state.current).toBe(2);
      expect(serverState(a.state)).toBe("ready");
    });

    it("retires the upstream and lets other in-flight calls finish before terminating (problem 2)", () => {
      const a = actor();
      a.send({ type: "call", id: "c1" });
      a.send({ type: "started", gen: 1 });
      // Second call starts while c1 is still in flight.
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
        { type: "forward", id: "c2", gen: 1 },
      ]);

      // c2 fails with connectionLost -> gen 1 becomes retiring (NOT terminated yet), current is null.
      expect(
        main(a.send({ type: "callDone", gen: 1, id: "c2", ok: false, connectionLost: "dropped" })),
      ).toEqual([]);
      expect(a.state.current).toBeNull();
      expect(a.state.upstreams[1]?.status).toBe("retiring");

      // c1 finishes -> now gen 1 terminates.
      expect(main(a.send({ type: "callDone", gen: 1, id: "c1", ok: true }))).toEqual([
        { type: "terminate", gen: 1 },
      ]);
      expect(a.state.upstreams[1]?.status).toBe("terminating");
    });

    it("reconnects immediately without backoff after an expired session (problem 4)", () => {
      const a = actor();
      a.send({ type: "call", id: "c1" });
      a.send({ type: "started", gen: 1 });

      // c1 fails with 404 expired session (noBackoff: true).
      expect(
        main(
          a.send({
            type: "callDone",
            gen: 1,
            id: "c1",
            ok: false,
            connectionLost: "session expired (404)",
            noBackoff: true,
          }),
        ),
      ).toEqual([{ type: "terminate", gen: 1 }]);
      a.send({ type: "terminated", gen: 1 });

      // Immediate retry at the exact same timestamp (no advance!) spawns gen 2 immediately.
      expect(main(a.send({ type: "call", id: "c2" }))).toEqual([
        { type: "spawn", gen: 2, profile: "a" },
      ]);
    });
  });

  describe("multi-upstream tracked processes (ADR 004 follow-up)", () => {
    it("tracks PIDs across switch overlap, retiring, and termination", () => {
      const a = actor();
      const p1 = { pid: 101, startTime: "Mon Jan  1 10:00:00 2027" };
      const p1Child = { pid: 102, startTime: "Mon Jan  1 10:00:01 2027" };
      const p2 = { pid: 201, startTime: "Mon Jan  1 10:00:05 2027" };
      const p2Child = { pid: 202, startTime: "Mon Jan  1 10:00:06 2027" };

      // Gen 1 starts and reports its root + grandchild PIDs.
      a.send({ type: "call", id: "c1" });
      expect(main(a.send({ type: "trackedProcesses", gen: 1, processes: [p1] }))).toEqual([
        { type: "syncTrackedProcesses", processes: [p1] },
      ]);
      a.send({ type: "started", gen: 1 });
      expect(main(a.send({ type: "trackedProcesses", gen: 1, processes: [p1, p1Child] }))).toEqual([
        { type: "syncTrackedProcesses", processes: [p1, p1Child] },
      ]);

      // Switch to b while c1 is still in flight on gen 1: gen 2 spawns and reports its PIDs
      // while gen 1 is still serving. Combined set must include both upstreams.
      a.send({ type: "switch", id: "s1", profile: "b" });
      expect(main(a.send({ type: "trackedProcesses", gen: 2, processes: [p2, p2Child] }))).toEqual([
        { type: "syncTrackedProcesses", processes: [p1, p1Child, p2, p2Child] },
      ]);

      // Gen 2 becomes serving, gen 1 becomes retiring: both remain tracked.
      a.send({ type: "started", gen: 2 });
      expect(a.state.upstreams[1]?.status).toBe("retiring");
      expect(combinedTrackedProcesses(a.state)).toEqual([p1, p1Child, p2, p2Child]);

      // c1 finishes on gen 1 -> gen 1 enters terminating, still tracked until terminated.
      expect(main(a.send({ type: "callDone", gen: 1, id: "c1", ok: true }))).toEqual([
        { type: "terminate", gen: 1 },
      ]);
      expect(combinedTrackedProcesses(a.state)).toEqual([p1, p1Child, p2, p2Child]);

      // Gen 1 finishes terminating -> only gen 2's PIDs remain.
      expect(main(a.send({ type: "terminated", gen: 1 }))).toEqual([
        { type: "syncTrackedProcesses", processes: [p2, p2Child] },
      ]);

      // Stale trackedProcesses update for already-terminated gen 1 is ignored.
      expect(main(a.send({ type: "trackedProcesses", gen: 1, processes: [p1] }))).toEqual([]);
      expect(combinedTrackedProcesses(a.state)).toEqual([p2, p2Child]);

      // Closing and terminating gen 2 clears the tracked set.
      a.send({ type: "close", id: "x" });
      expect(main(a.send({ type: "terminated", gen: 2 }))).toEqual([
        { type: "resolve", id: "x", value: undefined },
        { type: "syncTrackedProcesses", processes: [] },
      ]);
    });

    it("removes starting upstream PIDs when startFailed arrives", () => {
      const a = actor();
      const p1 = { pid: 101, startTime: "t1" };
      const p2 = { pid: 201, startTime: "t2" };

      a.send(
        { type: "call", id: "c1" },
        { type: "trackedProcesses", gen: 1, processes: [p1] },
        { type: "started", gen: 1 },
        { type: "callDone", gen: 1, id: "c1", ok: true },
        { type: "switch", id: "s1", profile: "b" },
        { type: "trackedProcesses", gen: 2, processes: [p2] },
      );
      expect(combinedTrackedProcesses(a.state)).toEqual([p1, p2]);

      expect(main(a.send({ type: "startFailed", gen: 2, error: "boom" }))).toEqual([
        { type: "reject", id: "s1", error: "boom" },
        { type: "syncTrackedProcesses", processes: [p1] },
      ]);
    });
  });

  describe("formatTransition debug log", () => {
    it("formats msg -> effects compactly without leaking setting values or error payloads", () => {
      const secretVal = "super-secret-token-value-12345";
      const line = formatTransition(
        "fx",
        {
          type: "switch",
          id: "r1",
          profile: "b",
          overridesPatch: { apiKey: secretVal, port: "8080" },
        },
        [
          { type: "clearIdleTimer" },
          { type: "spawn", gen: 2, profile: "b", overrides: { apiKey: secretVal, port: "8080" } },
          { type: "reject", id: "r1", error: `failed with ${secretVal}` },
        ],
      );
      expect(line).toBe(
        "[simple-mcp:debug] fx: switch(id=r1, profile=b, overrides=[apiKey,port]) -> [clearIdleTimer, spawn(gen=2, profile=b, overrides=[apiKey,port]), reject(id=r1)]",
      );
      expect(line).not.toContain(secretVal);
    });
  });
});
