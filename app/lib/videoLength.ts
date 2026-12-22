// How long a picked video is, read from the file on this phone before anything uploads (metadata only,
// so a 4 GB file is never loaded). null when the browser cannot read it: the screen then says nothing
// rather than guess. Never sent anywhere.
export function readVideoSeconds(file: File, timeoutMs = 8000): Promise<number | null> {
  if (!file.type.startsWith("video/")) return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    let done = false;
    const finish = (seconds: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.removeAttribute("src");
      v.load();
      URL.revokeObjectURL(url);
      resolve(seconds != null && Number.isFinite(seconds) && seconds > 0 ? seconds : null);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    v.preload = "metadata";
    v.muted = true;
    v.onloadedmetadata = () => finish(v.duration);
    v.onerror = () => finish(null);
    v.src = url;
  });
}
