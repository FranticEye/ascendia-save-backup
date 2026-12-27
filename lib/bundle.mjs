// The bundle file format: gzip members glued together, one per save. The whole file is itself a valid .gz.
// A member unzips to "<header JSON>\n<save JSON>". The header says whose save it is, so files are useful even
// without the database index.
import { gzipSync, gunzipSync } from 'node:zlib';

export function packMember(header, value) {
  const json = JSON.stringify(value);
  const gz = gzipSync(Buffer.from(JSON.stringify({ v: 1, ...header }) + '\n' + json, 'utf8'));
  return { gz, size: Buffer.byteLength(json) };
}

export function unpackMember(buf) {
  const text = gunzipSync(buf).toString('utf8');
  const nl = text.indexOf('\n');
  if (nl < 0) throw new Error('not a save bundle member');
  return { header: JSON.parse(text.slice(0, nl)), value: JSON.parse(text.slice(nl + 1)) };
}

export const cut = (buf, offset, length) => {
  if (offset < 0 || offset + length > buf.length) throw new Error('bundle is shorter than its index says');
  return buf.subarray(offset, offset + length);
};
