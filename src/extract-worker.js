// Reads the text out of one uploaded PDF or Word file, in a worker thread (see extractText
// in resume.js). A file built to make the reader spin or swell then only ties up this
// thread, which is stopped after a time limit, instead of the server everyone shares.
import { parentPort, workerData } from 'node:worker_threads';
import { readColumns, readTables } from './readorder.js';

const { kind, bytes } = workerData;
try {
  // `columns`: read down each column (or each side of a table), when the file has any.
  let text, columns = null;
  if (kind === 'pdf') {
    const { getDocumentProxy, extractText } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    text = (await extractText(pdf, { mergePages: true })).text;
    parentPort.postMessage({ text, more: true }); // kept if looking for columns takes too long
    columns = await (async () => {
      if (pdf.numPages > 10) return null; // no resume, and read as written
      const pages = [];
      for (let n = 1; n <= pdf.numPages; n++) {
        const page = await pdf.getPage(n);
        const { items } = await page.getTextContent();
        pages.push({ width: page.view[2] - page.view[0], items: items.filter(i => i.str).map(i => ({ str: i.str, x: i.transform[4] - page.view[0], y: i.transform[5], w: i.width, h: i.height })) });
      }
      return readColumns(pages);
    })().catch(() => null); // the text itself still counts
  } else {
    const { default: mammoth } = await import('mammoth');
    text = (await mammoth.extractRawText({ buffer: Buffer.from(bytes) })).value;
    parentPort.postMessage({ text, more: true });
    columns = await mammoth.convertToHtml({ buffer: Buffer.from(bytes) }, { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) })
      .then(r => readTables(r.value), () => null);
  }
  parentPort.postMessage({ text, columns });
} catch {
  parentPort.postMessage({ failed: true });
}
