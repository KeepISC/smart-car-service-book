// The database holds durable work and ten-minute leases. Every server instance may run
// this loop: SKIP LOCKED prevents double claims; failures remain queued for retry.
export function startVehiclePhotoCleanup({
  photos,
  intervalMs = 60000,
  onError = () => {},
  onSuccess = () => {},
}) {
  let pending
  let stopped = false
  const run = () => {
    if (stopped || pending) return
    pending = photos
      .cleanup(100)
      .then(onSuccess)
      .catch(onError)
      .finally(() => {
        pending = undefined
      })
  }
  const timer = setInterval(run, intervalMs)
  timer.unref()
  run()
  return async () => {
    stopped = true
    clearInterval(timer)
    await pending
  }
}
