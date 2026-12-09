// ─── OCR helpers for AI evaluation (Pipeline 6) ─────────────────────────────────
//
// 1. `ocrDocument` — the ONLY place that talks to the OCR server (ocr_server.py,
//    port 8000). Every call goes through a small limiter, so the OCR server never
//    receives more requests at once than EVAL_OCR_CONCURRENCY (default 1); extra
//    callers simply wait their turn.
//
// 2. `getAnswerKeyText` — OCR for an UPLOADED model answer sheet (PDF / image).
//    The file is read by OCR ONCE and the text is saved on the answer sheet row:
//
//        viaexam_question_paper_answers.answers = { pdfUrl, ocr: { text, sourceUrl, at } }
//
//    Every later student evaluation reuses the saved text instead of OCR-ing the
//    same model answer again. Re-uploading the PDF replaces `answers`, so a stale
//    cache is dropped automatically (and `sourceUrl` is checked as well).
//    Concurrent evaluations of the same answer key share ONE in-flight OCR run.

import axios from "axios";
import FormData from "form-data";
import fs from "fs";
import path from "path";
import QuestionPaperAnswer from "../../models/question-paper/StandardAnswer.model";
import { pythonServices, serviceHeaders, type TraceIds } from "../../config/pythonServices";
import logger from "../../config/logger";
import { localPathOf } from "../../utils/localFileStorage";
import { PermanentJobError } from "../../queue/types";

const positiveInt = (value: string | undefined, fallback: number) => {
  const n = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** Large multi-page PDFs on CPU are slow: 1 hour per document unless EVAL_OCR_TIMEOUT_MIN says otherwise. */
export const ocrTimeoutMs = () => positiveInt(process.env.EVAL_OCR_TIMEOUT_MIN, 60) * 60_000;

/** Runs at most `max` async tasks at a time; the rest wait in FIFO order. */
export function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];

  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

const withOcrSlot = createLimiter(positiveInt(process.env.EVAL_OCR_CONCURRENCY, 1));

/** Sends one document to the OCR server and returns its markdown text. `trace` names the
 *  answer sheet, so the OCR server's LangSmith trace joins that sheet's thread. */
export async function ocrDocument(file: Buffer, fileName: string, contentType?: string, trace?: TraceIds): Promise<string> {
  return withOcrSlot(async () => {
    const form = new FormData();
    form.append("file", file, { filename: fileName, contentType: contentType || undefined });

    const res = await axios.post(pythonServices.ocrUrl(), form, {
      headers: { ...form.getHeaders(), ...serviceHeaders("ocr", trace) },
      timeout: ocrTimeoutMs(),
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });
    return String(res.data?.combined_markdown ?? "");
  });
}

/**
 * An answer-key file stored by this server (uploads/private/model-answers/…), read from disk.
 * Null for a file kept anywhere else — an upload an older version sent to an outside storage
 * service: nothing is downloaded from another site.
 */
async function loadFile(url: string): Promise<{ buffer: Buffer; fileName: string } | null> {
  const local = localPathOf(url);
  if (!local) return null;
  const ext = (path.extname(local).match(/^\.(pdf|png|jpe?g|webp)$/i)?.[0] ?? ".pdf").toLowerCase();
  return { buffer: await fs.promises.readFile(local), fileName: `answer_key${ext}` };
}

/** Why an uploaded model answer can't be read, for the teacher (the sheet fails with it). */
const NOT_ON_THIS_SERVER =
  "The uploaded model answer file is not stored on this server (it was uploaded before files were kept here). " +
  "Please upload the model answer again, then evaluate the sheet.";

const parseAnswers = (value: unknown): Record<string, any> | null => {
  let data = value;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, any>) : null;
};

const inFlight = new Map<string, Promise<string>>();

/**
 * The uploaded model answer file itself (PDF / image) — sent to the AI with its OCR text, so a
 * diagram part is compared with the teacher's drawing. Null when the answer sheet is typed, the
 * file can't be read, or it is larger than `maxBytes`.
 */
export async function getAnswerKeyFile(answerId: string, maxBytes = 15 * 1024 * 1024): Promise<{ buffer: Buffer; fileName: string } | null> {
  const row = await QuestionPaperAnswer.findOne({ where: { answerId } });
  const answers = parseAnswers(row?.answers);
  const sourceUrl: string | undefined = answers?.pdfUrl || answers?.fileUrl;
  if (!row || !sourceUrl) return null;
  try {
    const file = await loadFile(sourceUrl);
    if (!file) {
      logger.warn(`[AnswerKey] The uploaded model answer file of ${answerId} is not stored on this server; its pages are not sent with the evaluation.`);
      return null;
    }
    return file.buffer.length <= maxBytes ? file : null;
  } catch (err: any) {
    logger.warn(`[AnswerKey] Could not read the uploaded model answer file of ${answerId}: ${err?.message || err}`);
    return null;
  }
}

/**
 * Text of an uploaded model answer sheet — from the saved OCR cache when present,
 * otherwise OCR-ed once, saved, and returned. Returns null when the answer sheet
 * has typed answers (nothing to OCR).
 */
export async function getAnswerKeyText(answerId: string): Promise<string | null> {
  const row = await QuestionPaperAnswer.findOne({ where: { answerId } });
  const answers = parseAnswers(row?.answers);
  const sourceUrl: string | undefined = answers?.pdfUrl || answers?.fileUrl;
  if (!row || !answers || !sourceUrl) return null;

  // Cache hit: this exact file was already read.
  if (answers.ocr?.sourceUrl === sourceUrl && typeof answers.ocr?.text === "string" && answers.ocr.text.trim()) {
    return answers.ocr.text;
  }

  const key = `${answerId}:${sourceUrl}`;
  const running = inFlight.get(key);
  if (running) return running; // another evaluation is already reading this key

  const job = (async () => {
    logger.info(`[AnswerKey OCR] Reading uploaded model answer ${answerId} once: ${sourceUrl}`);
    const file = await loadFile(sourceUrl);
    // Not retried: the file will not appear by waiting. Its text was never saved, so marking would
    // run without a model answer for every part.
    if (!file) throw new PermanentJobError(NOT_ON_THIS_SERVER);
    const { buffer, fileName } = file;
    const text = (await ocrDocument(buffer, fileName)).trim();
    if (!text) throw new Error("The OCR server returned no text for the uploaded model answer sheet.");

    // Save only if the file was not replaced while we were reading it.
    const fresh = await QuestionPaperAnswer.findOne({ where: { answerId } });
    const freshAnswers = parseAnswers(fresh?.answers);
    if (fresh && freshAnswers && (freshAnswers.pdfUrl || freshAnswers.fileUrl) === sourceUrl) {
      await fresh.update({
        answers: { ...freshAnswers, ocr: { text, sourceUrl, at: new Date().toISOString() } },
      });
    }
    logger.info(`[AnswerKey OCR] Saved OCR text for model answer ${answerId} (${text.length} chars).`);
    return text;
  })().finally(() => inFlight.delete(key));

  inFlight.set(key, job);
  return job;
}
