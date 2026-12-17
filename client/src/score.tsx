import { useEffect, useRef, useState } from "react";
import { api, write, type Piece } from "./api";
import { ErrorMessage } from "./ui";
type ScoreProps = { piece: Piece; targetPage?: number | null; jump?: number };
export function ScoreViewer(props: ScoreProps) {
  // A new piece gets fresh state before any render or effect can use the old page.
  return <PieceScoreViewer key={props.piece.id} {...props} />;
}

function PieceScoreViewer({ piece, targetPage, jump = 0 }: ScoreProps) {
  const host = useRef<HTMLDivElement>(null),
    canvas = useRef<HTMLCanvasElement>(null),
    [page, setPage] = useState(targetPage ?? 1),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [pages, setPages] = useState<number[]>([]);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (piece.file_type === "pdf" && targetPage) setPage(targetPage);
  }, [piece.file_type, targetPage, jump]);
  useEffect(() => {
    if (jump) {
      panel.current?.scrollIntoView({ block: "start" });
      panel.current?.querySelector(".score-surface")?.scrollTo(0, 0);
    }
  }, [jump]);
  const safePage = Math.min(Math.max(1, page), Math.max(1, piece.page_count));
  const renderKey = JSON.stringify([
    piece.sheet_asset_id,
    piece.file_type,
    safePage,
  ]);
  const current = useRef({ key: renderKey });
  if (current.current.key !== renderKey) current.current = { key: renderKey };
  const generation = current.current;
  const mounted = useRef(true);

  useEffect(() => {
    let live = true;
    const load = () =>
      api<{ page_number: number; state: string }[]>(
        `pieces/${piece.id}/previews`,
      )
        .then((rows) => {
          if (live && current.current === generation)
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
  }, [piece.id, generation]);
  useEffect(() => {
    let disposed = false,
      destroy: (() => void) | undefined;
    const targetHost = host.current,
      targetCanvas = canvas.current;
    const active = () => !disposed && current.current === generation;
    const clear = () => {
      targetHost?.replaceChildren();
      if (targetCanvas) targetCanvas.width = 0;
    };
    clear();
    if (active()) {
      setError("");
      setBusy(true);
    }
    (async () => {
      if (piece.file_type === "musicxml" || piece.file_type === "mxl") {
        const { OpenSheetMusicDisplay, MXLHelper } =
          await import("opensheetmusicdisplay");
        if (!active() || !targetHost) return;
        const osmd = new OpenSheetMusicDisplay(targetHost, {
          autoResize: true,
          drawTitle: true,
          backend: "svg",
        });
        const controller = new AbortController();
        destroy = () => {
          controller.abort();
          osmd.clear();
        };
        const response = await fetch(`/api/v2/media/${piece.sheet_asset_id}`, {
          signal: controller.signal,
        });
        if (!active()) return;
        if (!response.ok) throw new Error("Score unavailable");
        const data = await response.arrayBuffer();
        if (!active()) return;
        const text =
          piece.file_type === "mxl"
            ? await MXLHelper.MXLtoXMLstring(new Blob([data]))
            : new TextDecoder().decode(data);
        if (!active()) return;
        const document = new DOMParser().parseFromString(
          text,
          "application/xml",
        );
        if (document.querySelector("parsererror"))
          throw new Error("Invalid MusicXML");
        if (!active()) return;
        await osmd.load(document);
        if (active()) osmd.render();
      } else if (piece.file_type === "pdf") {
        const pdfjs = await import("pdfjs-dist");
        if (!active()) return;
        const worker = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url"))
          .default;
        if (!active()) return;
        pdfjs.GlobalWorkerOptions.workerSrc = worker;
        const loading = pdfjs.getDocument({
          url: `/api/v2/media/${piece.sheet_asset_id}`,
          disableAutoFetch: true,
          disableStream: true,
        });
        let renderTask:
          ReturnType<import("pdfjs-dist").PDFPageProxy["render"]> | undefined;
        destroy = () => {
          renderTask?.cancel();
          void loading.destroy().catch(() => {});
        };
        const pdf = await loading.promise;
        if (!active()) return;
        const p = await pdf.getPage(Math.min(safePage, pdf.numPages));
        if (!active() || !targetCanvas) return;
        const viewport = p.getViewport({ scale: 1.25 });
        targetCanvas.width = viewport.width;
        targetCanvas.height = viewport.height;
        if (!active()) return;
        renderTask = p.render({ canvas: targetCanvas, viewport });
        await renderTask.promise;
      }
    })()
      .catch((e) => {
        if (active()) setError(`Score could not be displayed: ${e.message}`);
      })
      .finally(() => {
        if (active()) setBusy(false);
      });
    return () => {
      disposed = true;
      clear();
      destroy?.();
      clear();
    };
  }, [piece.id, piece.sheet_asset_id, piece.file_type, safePage, generation]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function requestPage() {
    const requested = generation;
    try {
      await write(`pieces/${piece.id}/previews`, { pages: [safePage] });
    } catch (e) {
      if (mounted.current && current.current === requested)
        setError((e as Error).message);
    }
  }
  return (
    <section ref={panel} className="score-panel">
      <div className="section-heading">
        <h2>Sheet music</h2>
        {piece.file_type === "pdf" && (
          <label>
            Page
            <select
              aria-label="Score page"
              value={safePage}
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
            {pages.includes(safePage)
              ? `Page ${safePage} preview ready`
              : `Page ${safePage} preview not generated`}
          </span>
          {!pages.includes(safePage) && (
            <button onClick={requestPage}>Load page preview</button>
          )}
        </div>
      )}
      <ErrorMessage message={error} />
      {busy && <p role="status">Opening score…</p>}
      <div className="score-surface">
        {piece.file_type === "image" ? (
          <img
            key={renderKey}
            alt={`Sheet music for ${piece.title}`}
            src={`/api/v2/media/${piece.sheet_asset_id}`}
          />
        ) : piece.file_type === "pdf" ? (
          <canvas
            key={renderKey}
            ref={canvas}
            aria-label={`Score page ${safePage}`}
          />
        ) : (
          <div key={renderKey} ref={host} />
        )}
      </div>
    </section>
  );
}
