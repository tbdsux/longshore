"use client";

import { type HTMLAttributes, useEffect } from "react";

declare module "react" {
  namespace JSX {
    interface IntrinsicElements {
      "upload-demo": HTMLAttributes<HTMLElement> & { "data-dropped-at": number };
    }
  }
}

// A 500 MB file as a stack of containers, one per 8 MB part. It follows spec/protocol.md: 48 MB chunks, parts that were
// stored stay stored, and finish is repeated until onStored succeeds.
const PARTS = 63;
const COLUMNS = 9;
const ROWS = 7;
// What people see without JavaScript, or before it runs: an upload that lost its connection.
const DROPPED_AT = 25;

export function UploadDemo() {
  // Only browsers have HTMLElement, so the build can't load this.
  useEffect(() => void import("./upload-demo-element.ts"), []);

  return (
    <upload-demo data-dropped-at={DROPPED_AT}>
      <p className="file">
        <strong>interview.mp4</strong> <span>500 MB</span>
      </p>
      <div className="stack" aria-hidden="true">
        {Array.from({ length: PARTS }, (_, i) => (
          <i
            key={i}
            style={{ gridArea: `${ROWS - Math.floor(i / COLUMNS)} / ${(i % COLUMNS) + 1}` }}
            className={i < DROPPED_AT ? "stored" : undefined}
          />
        ))}
      </div>
      <p className="summary">
        <strong data-stored>200 MB</strong> stored.{" "}
        <span role="status" data-status>
          The connection dropped.
        </span>
      </p>
      <ol className="log" aria-label="Requests" data-log>
        <li>
          <code>PATCH from 192 MB</code> <span>connection lost</span>
        </li>
      </ol>
      <div className="buttons" hidden>
        <button type="button" data-main>
          Reconnect
        </button>
        <button type="button" data-fail aria-pressed="false">
          Make onStored fail once
        </button>
      </div>
    </upload-demo>
  );
}
