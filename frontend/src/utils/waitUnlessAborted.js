// Resolves true after the delay or false if the signal is aborted.
export function waitUnlessAborted(delay, signal) {
    if (signal.aborted) return Promise.resolve(false)
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', cancel)
            resolve(true)
        }, delay)
        function cancel() {
            clearTimeout(timer)
            resolve(false)
        }
        signal.addEventListener('abort', cancel, { once: true })
    })
}
