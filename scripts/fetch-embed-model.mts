import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// The memory layer's built-in embedding model, shipped inside the installer
// so a fresh install has working memory with no API key and no cost.
// BGE-small-en-v1.5 (MIT, BAAI), int8 ONNX export by Xenova: 384 dims,
// ~34 MB. Pinned to one revision and verified by sha256; a changed file is
// a different vector space, so it must never arrive silently.
export const MODEL = {
  id: 'bge-small-en-v1.5',
  repo: 'Xenova/bge-small-en-v1.5',
  revision: 'ea104dacec62c0de699686887e3f920caeb4f3e3',
  files: {
    'onnx/model_quantized.onnx': '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4',
    'tokenizer.json': 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
    'tokenizer_config.json': '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
    'config.json': 'fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350',
  } as Record<string, string>,
};

const root = path.resolve(import.meta.dirname, '..');
export const modelDir = path.join(root, 'models', MODEL.id);
const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

export async function fetchModel(dir = modelDir) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [remote, digest] of Object.entries(MODEL.files)) {
    const file = path.join(dir, path.basename(remote));
    if (fs.existsSync(file) && sha256(file) === digest) continue;
    const url = `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}/${remote}`;
    const res = await fetch(url);
    if (!res.ok) throw Error(`Embedding model download failed (${res.status}): ${url}`);
    const tmp = `${file}.part`;
    fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));
    const got = sha256(tmp);
    if (got !== digest) { fs.rmSync(tmp, { force: true }); throw Error(`${remote}: sha256 ${got}, expected ${digest}`); }
    fs.renameSync(tmp, file);
    console.log(`fetched ${remote}`);
  }
  console.log(`embedding model ready: ${path.relative(root, dir)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await fetchModel();
