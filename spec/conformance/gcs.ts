// The part of Google Cloud Storage that Longshore uses: its XML API's multipart uploads, and a token endpoint for
// GOOGLE_APPLICATION_CREDENTIALS. Bytes go to S3, whose multipart uploads work the same way.
// https://docs.cloud.google.com/storage/docs/multipart-uploads
import { writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, DeleteObjectCommand,
  HeadObjectCommand, type S3Client, UploadPartCommand,
} from "@aws-sdk/client-s3";

const TOKEN = "conformance-token";
interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}
/** Requests that were refused once, as if Google was briefly unavailable. Trying again must work. */
const refused = new Set<string>();
let requests = 0;
const refuse = (status: number, name: string) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });

async function answer(s3: S3Client, req: http.IncomingMessage, body: Buffer): Promise<Reply> {
  const url = new URL(req.url!, "http://gcs");

  if (url.pathname === "/token") {
    if (!/devstorage\.read_write|cloud-platform/.test(decodeURIComponent(body.toString()))) throw refuse(400, "invalid_scope");

    const token = { access_token: TOKEN, issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "Bearer", expires_in: 3600 };

    return { headers: { "Content-Type": "application/json" }, body: JSON.stringify(token) };
  }

  if (req.headers.authorization !== `Bearer ${TOKEN}`) throw refuse(401, "AuthenticationRequired");

  if (/POST|PUT/.test(req.method!) && req.headers["content-length"] === undefined) throw refuse(411, "MissingContentLength");

  const request = `${req.method} ${req.url}`;

  if (++requests % 5 === 0 && !refused.has(request)) {
    refused.add(request);

    throw refuse(503, "ServiceUnavailable");
  }

  const [, Bucket, ...path] = url.pathname.split("/");
  const object = { Bucket: Bucket!, Key: path.join("/") };
  const UploadId = url.searchParams.get("uploadId") ?? undefined;

  switch (req.method) {
    case "POST": {
      if (url.searchParams.has("uploads")) {
        const created = await s3.send(new CreateMultipartUploadCommand({ ...object, ContentType: req.headers["content-type"] }));

        return { body: `<?xml version="1.0" encoding="UTF-8"?>\n<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><UploadId>${created.UploadId}</UploadId></InitiateMultipartUploadResult>` };
      }

      const xml = /^<CompleteMultipartUpload>((?:<Part>.*?<\/Part>)+)<\/CompleteMultipartUpload>$/s.exec(body.toString());

      if (!xml) throw refuse(400, "MalformedCompleteMultipartUploadRequest");

      const Parts = [...xml[1]!.matchAll(/<Part><PartNumber>(\d+)<\/PartNumber><ETag>([^<]+)<\/ETag><\/Part>/g)].map(([, number, ETag]) => ({ PartNumber: Number(number), ETag }));
      await s3.send(new CompleteMultipartUploadCommand({ ...object, UploadId, MultipartUpload: { Parts } }));

      return {};
    }

    case "PUT": {
      // Parts with these endings take a while, for tests of what happens meanwhile.
      const wait = { slow: 5000, hang: 60_000 }[body.subarray(-4).toString()];

      if (wait) await new Promise((done) => setTimeout(done, wait));

      const PartNumber = Number(url.searchParams.get("partNumber"));
      const { ETag } = await s3.send(new UploadPartCommand({ ...object, UploadId, PartNumber, Body: body }));

      return { headers: { ETag: ETag! } };
    }

    case "HEAD": {
      const { ContentLength } = await s3.send(new HeadObjectCommand(object));

      return { headers: { "x-goog-stored-content-length": String(ContentLength) } };
    }

    case "DELETE":
      if (UploadId) await s3.send(new AbortMultipartUploadCommand({ ...object, UploadId }));
      else {
        // Unlike S3, Google Cloud Storage reports a missing object.
        await s3.send(new HeadObjectCommand(object)).catch(() => { throw refuse(404, "NoSuchKey"); });
        await s3.send(new DeleteObjectCommand(object));
      }

      return { status: 204 };
    default:
      throw refuse(405, "MethodNotAllowed");
  }
}

/** Starts the server, and writes credentials to `directory` that get their token from it. */
export async function startGcs(s3: S3Client, directory: string) {
  const server = http.createServer(async (req, res) => {
    // A server that is killed takes its connection with it.
    const chunks = await req.toArray().catch(() => undefined);

    if (!chunks) return;

    const { status = 200, headers, body: text = "" } = await answer(s3, req, Buffer.concat(chunks)).catch((error): Reply => ({
      status: error.$metadata?.httpStatusCode ?? 500,
      body: `<?xml version='1.0' encoding='UTF-8'?><Error><Code>${error.name}</Code></Error>`,
    }));
    res.writeHead(status, { ...(req.method !== "HEAD" && status !== 204 && { "Content-Length": Buffer.byteLength(text) }), ...headers });
    res.end(req.method === "HEAD" ? undefined : text);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const subject = `${directory}/subject-token`;
  const credentials = `${directory}/credentials.json`;
  writeFileSync(subject, "conformance");
  writeFileSync(credentials, JSON.stringify({
    type: "external_account",
    audience: "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/conformance/providers/conformance",
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: `${url}/token`,
    credential_source: { file: subject },
  }));

  return { url, credentials, close: () => server.close() };
}
