// One file in a dump's upload list: its name, a meter, and a status. A failed file says why, in plain words,
// under its name (the reason was kept in state but never shown: a duplicate video read only "Failed").
export interface UploadLineData {
  file: { name: string };
  fraction: number;
  status: "uploading" | "uploaded" | "failed";
  error?: string;
}

export function UploadLine({ l }: { l: UploadLineData }) {
  return (
    <div className="list-row">
      <div className="grow">
        <div className="title truncate">{l.file.name}</div>
        <div className={`meter dump-meter${l.status === "failed" ? " bad" : ""}`}>
          <span style={{ width: `${l.fraction * 100}%` }} />
        </div>
        {l.status === "failed" && l.error ? (
          <p className="hint look-error" data-upload-error role="alert">
            {l.error}
          </p>
        ) : null}
      </div>
      <span className="meta nums dump-pct">{l.status === "uploaded" ? "Uploaded" : l.status === "failed" ? "Failed" : `${Math.round(l.fraction * 100)}%`}</span>
    </div>
  );
}
