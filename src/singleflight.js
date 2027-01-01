// Single-flight for work that belongs to ONE companion connection and contains an await
// during which the user can disconnect: having the companion sign the broker token, and
// building the publisher with it (src/app.js).
//
//   run(fn)    starts fn(check), or returns the promise of the run already under way.
//              fn calls check() after each await, before it acts on shared state: it
//              throws once the connection the run was started for has ended.
//   cancel()   ends the connection: every run under way fails its next check(), and the
//              next run() starts afresh instead of waiting on a run that is now void.
//
// cancel() is a call rather than a comparison of state.transport, because disconnectAll
// clears that field only after awaiting the BLE disconnect, and a signature can still
// arrive during that await.
export function createSingleFlight() {
  let epoch = 0;
  let running = null;
  return {
    run(fn) {
      if (running) return running;
      const mine = epoch;
      const check = () => { if (mine !== epoch) throw new Error('the companion was disconnected'); };
      const p = (async () => fn(check))().finally(() => { if (running === p) running = null; });
      running = p;
      return p;
    },
    cancel() { epoch++; running = null; },
  };
}
