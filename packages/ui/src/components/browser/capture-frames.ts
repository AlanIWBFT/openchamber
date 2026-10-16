
const CAPTURE_FRAME_WAIT_MAX_MS = 1_000;
const CAPTURE_FRAME_TIMER_LATE_MS = 250;
// external: https://wayland.freedesktop.org/docs/html/apa.html#protocol-spec-wl_surface-request-frame A compositor may withhold frame callbacks for an invisible surface.
export const waitForTwoFrames = (): Promise<boolean> => new Promise((resolve) => {
  let frames = 0;
  let framesAtArm = 0;
  let due = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (drawn: boolean) => {
    clearTimeout(timer);
    resolve(drawn);
  };
  const onFrame = () => {
    frames += 1;
    if (frames >= 2) finish(true);
    else requestAnimationFrame(onFrame);
  };
  const arm = () => {
    framesAtArm = frames;
    due = performance.now() + CAPTURE_FRAME_WAIT_MAX_MS;
    timer = setTimeout(check, CAPTURE_FRAME_WAIT_MAX_MS);
  };
  const check = () => {
    if (frames > framesAtArm || performance.now() - due > CAPTURE_FRAME_TIMER_LATE_MS) arm();
    else finish(false);
  };
  requestAnimationFrame(onFrame);
  arm();
});
