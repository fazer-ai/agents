// A render thread that never answers: it takes the input and spins, so only the host's budget ends it.
declare var self: Worker;

self.onmessage = () => {
  for (;;) {
    // NOTE: busy on purpose; a timer here would let the thread idle and hide the termination.
  }
};
