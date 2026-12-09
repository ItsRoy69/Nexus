// A stand-in for the Forge host bridge. In a real UI Kit app the Forge CDN script defines
// `self.__bridge`; @forge/bridge reads it when imported and @forge/react sends every render
// ("reconcile") through it. Tests here record those calls and answer the ones they script
// (test/ui/bridge.ts). Tests that don't render UI never touch it.

interface BridgeCall {
  cmd: string;
  data: unknown;
}

type BridgeAnswer = (cmd: string, data: unknown) => unknown;

interface FakeBridgeState {
  calls: BridgeCall[];
  answer: BridgeAnswer | null;
}

const globals = globalThis as unknown as Record<string, unknown>;

const state = (globals.__fakeBridge as FakeBridgeState | undefined) ?? { calls: [], answer: null };
globals.__fakeBridge = state;
globals.self = globalThis;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.__bridge = {
  callBridge: async (cmd: string, data: unknown) => {
    state.calls.push({ cmd, data });
    return state.answer ? state.answer(cmd, data) : undefined;
  },
};
