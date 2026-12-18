// How a thread chooses which worker of an application a request is sent to, as the
// selectTarget hook of the thread interceptor.

// Sends the request to the worker with the fewest requests still waiting for a response,
// among the ones sent by the current thread. A worker which is busy with an expensive
// request, or with anything else, is slower to answer and therefore receives less.
//
// The targets come in round-robin order and the first one wins the ties, so that the
// requests are spread evenly whenever the workers are equally busy.
export function selectLeastInflight (targets) {
  let selected = targets[0]
  let lowest = selected.inflight

  for (let i = 1; i < targets.length && lowest > 0; i++) {
    const inflight = targets[i].inflight

    if (inflight < lowest) {
      selected = targets[i]
      lowest = inflight
    }
  }

  return selected
}

// Returns undefined for round-robin, which is what the interceptor does on its own.
//
// undici-thread-interceptor 2.x calls the selectTarget hook as (req, targets, ctx),
// unlike 1.x which called it as (targets, hostname, opts), so the selector is adapted.
export function createTargetSelector (loadBalancing) {
  return loadBalancing === 'least-inflight' ? (req, targets) => selectLeastInflight(targets) : undefined
}
