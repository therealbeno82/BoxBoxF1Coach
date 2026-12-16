// One outstanding renewal at a time. A stalled UI cannot queue a burst of
// future renewals, and Rust expires the hold independently after 300 ms.
export function createWheelTest(send, onError) {
  let current = null;
  let timer;
  let sequence = 0;
  const stop = () => {
    if (!current) return;
    const { id } = current;
    current = null;
    clearTimeout(timer);
    send("stop", id).catch(onError);
  };
  const start = (action) => {
    stop();
    const hold = { id: ++sequence };
    current = hold;
    const issue = async (command) => {
      try {
        await send(command, hold.id);
        if (current === hold) timer = setTimeout(() => issue("renew"), 80);
      } catch (error) {
        if (current !== hold) return;
        stop();
        onError(error);
      }
    };
    issue(action);
  };
  return { start, stop };
}
