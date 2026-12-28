// Blocks the thread for a while, so that the worker is still booting when the runtime is closed
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000)
