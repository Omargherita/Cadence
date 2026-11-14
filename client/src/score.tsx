import { useEffect, useRef, useState } from "react";
import { api, write, type Piece } from "./api";
import { ErrorMessage } from "./ui";
export function ScoreViewer({ piece }: { piece: Piece }) {
  const host = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    [page, setPage] = useState(1),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [pages, setPages] = useState<number[]>([]);
  useEffect(() => {
    let live = true;
    const load = () =>
      api<{ page_number: number; state: string }[]>(
        `pieces/${piece.id}/previews`,
      )
        .then((rows) => {
          if (live)
            setPages(
              rows.filter((r) => r.state === "ready").map((r) => r.page_number),
            );
        })
        .catch(() => {});
    void load();
    const t = setInterval(load, 3000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [piece.id]);
  useEffect(() => {
    let disposed = false,
      destroy: (() => void) | undefined;
    setError("");
    setBusy(true);
    (async () => {
      if (piece.file_type === "musicxml" || piece.file_type === "mxl") {
        const { OpenSheetMusicDisplay, MXLHelper } =
          await import("opensheetmusicdisplay");
        if (disposed || !host.current) return;
        const osmd = new OpenSheetMusicDisplay(host.current, {
          autoResize: true,
          drawTitle: true,
          backend: "svg",
        });
        destroy = () => osmd.clear();
        const response = await fetch(`/api/v2/media/${piece.sheet_asset_id}`);
        if (!response.ok) throw new Error("Score unavailable");
        const data = await response.arrayBuffer();
        const text =
          piece.file_type === "mxl"
            ? await MXLHelper.MXLtoXMLstring(new Blob([data]))
            : new TextDecoder().decode(data);
        const document = new DOMParser().parseFromString(
          text,
          "application/xml",
        );
        if (document.querySelector("parsererror"))
          throw new Error("Invalid MusicXML");
        if (disposed) return;
        await osmd.load(document);
        if (!disposed) osmd.render();
      } else if (piece.file_type === "pdf") {
        const pdfjs = await import("pdfjs-dist");
        const worker = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url"))
          .default;
        pdfjs.GlobalWorkerOptions.workerSrc = worker;
        const loading = pdfjs.getDocument({
          url: `/api/v2/media/${piece.sheet_asset_id}`,
          disableAutoFetch: true,
          disableStream: true,
        });
        destroy = () => {
          void loading.destroy();
        };
        const pdf = await loading.promise;
        if (disposed) return;
        const p = await pdf.getPage(page),
          viewport = p.getViewport({ scale: 1.25 });
        if (disposed || !canvas.current) return;
        const c = canvas.current;
        c.width = viewport.width;
        c.height = viewport.height;
        await p.render({ canvas: c, viewport }).promise;
      }
    })()
      .catch((e) => {
        if (!disposed) setError(`Score could not be displayed: ${e.message}`);
      })
      .finally(() => {
        if (!disposed) setBusy(false);
      });
    return () => {
      disposed = true;
      destroy?.();
    };
  }, [piece.id, piece.sheet_asset_id, piece.file_type, page]);
  async function requestPage() {
    try {
      await write(`pieces/${piece.id}/previews`, { pages: [page] });
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <section className="score-panel">
      <div className="section-heading">
        <h2>Sheet music</h2>
        {piece.file_type === "pdf" && (
          <label>
            Page
            <select
              aria-label="Score page"
              value={page}
              onChange={(e) => setPage(Number(e.target.value))}
            >
              {Array.from({ length: piece.page_count }, (_, i) => (
                <option key={i + 1} value={i + 1}>
                  {i + 1}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="muted">
        Preview: {piece.preview_status.replaceAll("_", " ")}
        {piece.page_count > 0 ? ` · ${piece.page_count} pages` : ""}
      </p>
      {piece.file_type === "pdf" && (
        <div className="inline">
          <span>
            {pages.includes(page)
              ? `Page ${page} preview ready`
              : `Page ${page} preview not generated`}
          </span>
          {!pages.includes(page) && (
            <button onClick={requestPage}>Load page preview</button>
          )}
        </div>
      )}
      <ErrorMessage message={error} />
      {busy && <p role="status">Opening score…</p>}
      <div className="score-surface">
        {piece.file_type === "image" ? (
          <img
            alt={`Sheet music for ${piece.title}`}
            src={`/api/v2/media/${piece.sheet_asset_id}`}
          />
        ) : piece.file_type === "pdf" ? (
          <canvas ref={canvas} aria-label={`Score page ${page}`} />
        ) : (
          <div ref={host} />
        )}
      </div>
    </section>
  );
}
