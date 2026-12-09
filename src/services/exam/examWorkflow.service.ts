/**
 * The exam workflow after the question paper is approved:
 *
 *   admin assigns a SCANNER ─► scanner uploads sheets / marks ABSENT ─► scanner completes (100%)
 *   admin assigns an EVALUATOR (in parallel) ─► evaluator evaluates 100% ─► marks reviewed
 *   admin PUBLISHES results ─► students see them ─► a student may ask for ONE recheck,
 *     within the school's recheck window (default 6 days after publishing)
 *   admin assigns the recheck (same evaluator or another teacher) ─► teacher completes it
 *
 * Scanning and evaluation go section by section, as papers are handed out and collected per
 * classroom: the admin gives a scanner and an evaluator all of an exam's sections or some of
 * them, each section is completed and reviewed on its own, and the exam is published once
 * every section is done (one paper, one result list for the class).
 *
 * Every multi-row change runs in one transaction and locks the row it decides
 * on (SELECT … FOR UPDATE), so two admins clicking at once can't publish twice
 * or leave two active scanners. Notifications are written in the same
 * transaction; their push is sent after commit (see Notification.afterCreate).
 */

import { gradeOn, recheckClosesAt, recheckCovers, recheckDeadlineOf, settingsOf } from "../academic/instituteSettings.service";
import type { RecheckPolicyRule } from "../../models/InstituteSettings.model";
import type { GradeBand } from "../../models/InstituteSettings.model";
import { logMarksChange } from "../academic/marks.service";
import { MARKS_CHANGE, MARKS_SOURCE } from "../../models/MarksAudit.model";
import httpStatus from "http-status";
import { Op, Transaction } from "sequelize";
import { sequelize } from "../../config/sequelize";
import Exam from "../../models/Exam.model";
import UserModal from "../../models/User.model";
import Role from "../../models/Role.model";
import EvaluationAssignment from "../../models/EvaluationAssignment.model";
import AIEvaluation from "../../models/AIEvaluation.model";
import RecheckRequest, { RECHECK_CATEGORIES, RECHECK_OPEN_STATUSES, recheckCategoryLabel, type ClaimedQuestion, type RecheckCategory } from "../../models/RecheckRequest.model";
import RecheckAssignment from "../../models/RecheckAssignment.model";
import { describeChanges, questionChanges, questionLabel } from "../../utils/questionMarks";
import { restoreFullAnswers } from "../../utils/answerSnippets";
import { printBitsOf, resultTemplateOf } from "../academic/reportTemplate.service";
import ClassResultsService from "./classResults.service";
import QuestionPaper from "../../models/question-paper/QuestionPaper.model";
import Subject from "../../models/Subject.model";
import Session from "../../models/Session.model";
import Section from "../../models/Section.model";
import ExamScannerAssignment, { SCAN_STATUS } from "../../models/ExamScannerAssignment.model";
import ScanReopenRequest, { REOPEN_STATUS } from "../../models/ScanReopenRequest.model";
import { invalidate } from "../../utils/memoCache";
import ExamAttendance, { ATTENDANCE_STATUS } from "../../models/ExamAttendance.model";
import StudentResult, { RESULT_STATUS } from "../../models/StudentResult.model";
import ApiError from "../../utils/ApiError";
import { newId } from "../../utils/idGenerator";
import { refreshExamStatus } from "./exam.service";
import { EXAM_INCLUDES, buildRoster, classSections, rosterBatch, countsOf, loadExam, narrowRoster, sectionKey, sectionsOfExam, studentsForExam, type ClassSections, type ExamSection, type Roster, type RosterRow, type RosterStudent } from "./examRoster.service";
import { maskName } from "../evaluation/evaluationAccess.service";
import { examLabel, instituteAdminIds, notifyAll, preview, workLabel } from "../notification/notifyPeople";
import TeacherProfile from "../../models/TeacherProfile.model";
import { specialisesIn } from "../../utils/specialization";
import { subjectTeacherIn } from "../academic/sessionSetup.service";
import { checkExamEvaluated } from "./examProgress";
import { assertCrossCheckDone, closeRoundForReopen, crossCheckStates, type CrossCheckState } from "./crossCheck.service";
import { mapLimit } from "../../utils/mapLimit";

// ─── Small helpers ───────────────────────────────────────────────────────────

const clean = (v: unknown) => String(v ?? "").trim();
const roleKey = (user: any) => String(user?.role?.role ?? "").toUpperCase().replace(/[\s_-]+/g, "");
const isAdmin = (user: any) => ["ADMIN", "INSTITUTEADMIN", "SUPERADMIN"].includes(roleKey(user));
const round2 = (n: number) => Math.round(n * 100) / 100;
const numOrNull = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : round2(Number(v)));
const textList = (v: unknown) => (Array.isArray(v) ? v.map((s) => clean(s)).filter(Boolean).slice(0, 12) : []);
const groupBy = <T>(list: T[], keyOf: (item: T) => string) => {
  const map = new Map<string, T[]>();
  for (const item of list) map.set(keyOf(item), [...(map.get(keyOf(item)) ?? []), item]);
  return map;
};
/** The latest of some dates (null when there are none). */
/** A claim deadline in notification text: "17 Nov 2026, 03:45 pm" (the school's time). */
const deadlineText = (at: Date) =>
  at.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" });

/**
 * A result's recheck window as students' pages show it: the deadline, whether it is still
 * open and the window's length. `days` is the school's window now (for results published
 * before windows existed).
 */
const windowView = (result: { publishedAt: Date | string; recheckClosesAt?: Date | string | null }, days: number, now = Date.now()) => {
  const closesAt = recheckDeadlineOf(result, days);
  const length = Math.max(1, Math.round((closesAt.getTime() - new Date(result.publishedAt).getTime()) / 86_400_000));
  return { closesAt: closesAt.toISOString(), open: closesAt.getTime() > now, days: length };
};

const latest = (dates: (Date | null | undefined)[]) => {
  const times = dates.filter(Boolean).map((d) => new Date(d as Date).getTime());
  return times.length ? new Date(Math.max(...times)) : null;
};

/**
 * An evaluation's questions in paper order, as students, admins and teachers see them.
 * `key` is unique within the paper (the evaluation's question id, numbered again when two
 * share one); `label` is what people read ("Q3(b)"). With the evaluation's full texts (`texts`), answers
 * the evaluation service cut at 300 characters are shown whole.
 */
export const questionsOf = (evaluations: unknown, texts?: { student?: string | null; answerKey?: string | null }) => {
  const seen = new Set<string>();
  const list = Array.isArray(evaluations) ? evaluations : [];
  return (texts ? restoreFullAnswers(list, texts) : list).map((q: any, i: number) => {
    const label = questionLabel(q?.questionId ?? q?.question_id, i + 1);
    let key = label;
    if (seen.has(key)) key = `${label}#${i + 1}`;
    seen.add(key);
    // The pipelines write "Evaluated" when the model gave no feedback: that says nothing.
    const feedback = clean(q?.evaluation?.feedback ?? (typeof q?.feedback === "string" ? q.feedback : ""));
    return {
      key,
      label,
      text: clean(q?.questionText ?? q?.question_text ?? q?.question).slice(0, 2000),
      obtained: numOrNull(q?.marks?.obtained ?? q?.obtainedMarks ?? q?.score),
      maximum: numOrNull(q?.marks?.maximum ?? q?.maxMarks ?? q?.max_marks),
      status: clean(q?.status) || null,
      feedback: feedback && feedback.toLowerCase() !== "evaluated" ? feedback.slice(0, 2000) : null,
      strengths: textList(q?.evaluation?.strengths),
      improvements: textList(q?.evaluation?.improvements),
      /** What was read from the student's own sheet for this answer. */
      studentAnswer: clean(q?.studentAnswer ?? q?.student_answer_snippet).slice(0, 6000) || null,
    };
  });
};
export type PaperQuestion = ReturnType<typeof questionsOf>[number];

/** Scanner staff never see evaluation: their roster numbers stop at sheets in, absentees and pending. */
const scanCountsFor = (user: any, counts: Awaited<ReturnType<typeof buildRoster>>["counts"]) => {
  if (isAdmin(user)) return counts;
  const { evaluated: _evaluated, evaluationFailed: _failed, evaluationPercent: _percent, ...upload } = counts;
  return upload;
};

export const PAPER_APPROVED_STATUSES = ["Approved", "Live", "Completed"];

const paging = (query: any, defaultLimit = 10) => {
  const page = Math.max(1, parseInt(String(query?.page ?? "1"), 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(String(query?.limit ?? defaultLimit), 10) || defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
};
const pageInfo = (total: number, page: number, limit: number) => ({ total, page, limit, totalPages: Math.ceil(total / limit) });

const requireExam = async (instituteId: string, examId: string) => {
  const exam = await loadExam(instituteId, examId);
  if (!exam) throw new ApiError(httpStatus.NOT_FOUND, "Exam not found.");
  return exam;
};

/** The paper must be approved before sheets can be scanned or evaluated. */
const isPaperApproved = async (exam: any) => {
  if (PAPER_APPROVED_STATUSES.includes(exam.status)) return true;
  const refreshed = await refreshExamStatus(exam.examId);
  return Boolean(refreshed && PAPER_APPROVED_STATUSES.includes(refreshed));
};

const publishedCount = (examId: string, transaction?: Transaction) =>
  StudentResult.count({ where: { examId, isDeleted: false }, transaction });

/** The exam's active scanners: one row per section given out. */
const activeScanners = (examId: string, transaction?: Transaction, lock = false) =>
  ExamScannerAssignment.findAll({ where: { examId, isActive: true }, order: [["createdAt", "ASC"]], transaction, ...(lock ? { lock: Transaction.LOCK.UPDATE } : {}) });

/** The active scanner of one section of the exam (null: students without a section). */
const scannerOfSection = (examId: string, sectionId: string | null, transaction?: Transaction, lock = false) =>
  ExamScannerAssignment.findOne({ where: { examId, sectionId, isActive: true }, transaction, ...(lock ? { lock: Transaction.LOCK.UPDATE } : {}) });

/** The exam's active evaluators: one row per section given out. */
export const activeEvaluators = (examId: string, transaction?: Transaction) =>
  EvaluationAssignment.findAll({ where: { examId, isActive: true }, order: [["createdAt", "ASC"]], transaction });

/** The sections a request names: `sectionIds` (ids; "" = no section) or, when it names none, all of them. */
export const pickSections = (all: ExamSection[], raw: unknown): ExamSection[] => {
  const wanted = Array.isArray(raw) ? [...new Set(raw.map((v) => clean(v)))] : [];
  if (!wanted.length) return all;
  const byKey = new Map(all.map((s) => [sectionKey(s.sectionId), s]));
  const picked = wanted.map((key) => byKey.get(key));
  if (picked.some((s) => !s)) throw new ApiError(httpStatus.BAD_REQUEST, "One of the chosen sections isn't part of this exam. Reload and choose again.");
  return picked as ExamSection[];
};

/** "Section A", for messages about one section of a whole-class exam ("" for a section exam). */
const sectionText = (exam: any, s: { sectionId: string | null; sectionName: string }) =>
  exam.sectionId ? "" : s.sectionId ? `Section ${s.sectionName}` : "students without a section";

/**
 * Where scanning stands, section by section: a section is done when its scanner marked it
 * complete or — with no scanner given that section — every student in it has a sheet or is
 * absent. The exam is done when every section is.
 */
export const scanState = (roster: Roster, scanners: ExamScannerAssignment[]) => {
  const byKey = new Map(scanners.map((s) => [sectionKey(s.sectionId), s]));
  const sections = roster.sections.map((s) => {
    const scanner = byKey.get(sectionKey(s.sectionId)) ?? null;
    return { ...s, scanner, done: scanFinished(scanner, s.counts.pending, s.counts.total) };
  });
  return { sections, done: roster.counts.total > 0 && sections.every((s) => s.done) };
};

/** Where evaluation stands: every section needs its evaluator, and their review. */
export const reviewState = (roster: Roster, evaluators: EvaluationAssignment[]) => {
  const byKey = new Map(evaluators.map((e) => [sectionKey(e.sectionId), e]));
  const sections = roster.sections.map((s) => ({ ...s, evaluator: byKey.get(sectionKey(s.sectionId)) ?? null }));
  const reviewed = sections.length > 0 && sections.every((s) => Boolean(s.evaluator?.reviewedAt));
  const reviewedAt = reviewed ? new Date(Math.max(...sections.map((s) => new Date(s.evaluator!.reviewedAt as Date).getTime()))) : null;
  return { sections, reviewed, reviewedAt };
};

// ─── Stage of an exam (one word for lists and badges) ────────────────────────

export type ExamStage =
  | "PAPER_PENDING"
  | "READY_TO_SCAN"
  | "SCANNING"
  | "EVALUATING"
  | "CROSS_CHECK"
  | "REVIEWED"
  | "PUBLISHED";

const stageOf = (args: {
  paperApproved: boolean;
  /** A scanner has at least one section. */
  scannerAssigned: boolean;
  /** Every section's evaluator marked it reviewed. */
  reviewed: boolean;
  published: boolean;
  scanDone: boolean;
  /** The school cross-checks, and this exam's cross-check isn't done. */
  crossCheckWaiting?: boolean;
}): ExamStage => {
  if (args.published) return "PUBLISHED";
  if (!args.paperApproved) return "PAPER_PENDING";
  if (args.reviewed) return args.crossCheckWaiting ? "CROSS_CHECK" : "REVIEWED";
  if (args.scanDone) return "EVALUATING";
  if (args.scannerAssigned) return "SCANNING";
  return "READY_TO_SCAN";
};

/** Whether scanning is finished: the assigned scanner completed it, or — for exams
 *  without a scanner assignment — every student already has a sheet or is absent. */
const scanFinished = (scanner: ExamScannerAssignment | null, pending: number, total: number) =>
  scanner ? scanner.status === SCAN_STATUS.COMPLETED : total > 0 && pending === 0;

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN — pipeline overview
// ═════════════════════════════════════════════════════════════════════════════

/** One page of the institute's exams with where each one is in the workflow. */
const listPipeline = async (admin: any, query: any) => {
  const instituteId = admin.instituteId;
  const { page, limit, offset } = paging(query, 10);
  const where: any = { instituteId, isDeleted: false };
  if (clean(query?.examType)) where.examType = clean(query.examType);
  if (clean(query?.sessionId)) where.sessionId = clean(query.sessionId);
  if (clean(query?.classId)) where.classId = clean(query.classId);
  // One exam (a link to it), wherever the list is scoped.
  if (clean(query?.examId)) where.examId = clean(query.examId);

  const search = clean(query?.search);
  const include: any[] = EXAM_INCLUDES.map((inc) => ({ ...inc }));
  if (search) {
    const like = { [Op.iLike]: `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` };
    where[Op.or] = [
      { examType: like },
      { "$subject.subjectName$": like },
      { "$class.className$": like },
    ];
  }

  const { rows: exams, count } = await Exam.findAndCountAll({
    where,
    include,
    order: [["createdAt", "DESC"]],
    limit,
    offset,
    distinct: true,
    subQuery: false,
  });

  const examIds = exams.map((e) => e.examId);
  const [scanners, evaluators, published, claims, settings] = examIds.length
    ? await Promise.all([
        ExamScannerAssignment.findAll({ where: { examId: { [Op.in]: examIds }, isActive: true } }),
        EvaluationAssignment.findAll({ where: { examId: { [Op.in]: examIds }, isActive: true } }),
        StudentResult.findAll({
          where: { examId: { [Op.in]: examIds }, isDeleted: false },
          attributes: [
            "examId",
            [sequelize.fn("MIN", sequelize.col("publishedAt")), "publishedAt"],
            [sequelize.fn("MIN", sequelize.col("recheckClosesAt")), "recheckClosesAt"],
          ],
          group: ["examId"],
          raw: true,
        }) as unknown as Promise<{ examId: string; publishedAt: Date; recheckClosesAt: Date | null }[]>,
        RecheckRequest.findAll({
          where: { examId: { [Op.in]: examIds } },
          attributes: [
            "examId",
            [sequelize.fn("COUNT", sequelize.col("id")), "total"],
            [sequelize.literal(`COUNT(*) FILTER (WHERE "status" IN (${RECHECK_OPEN_STATUSES.map((s) => `'${s}'`).join(", ")}))`), "open"],
          ],
          group: ["examId"],
          raw: true,
        }) as unknown as Promise<{ examId: string; total: string | number; open: string | number }[]>,
        settingsOf(instituteId),
      ])
    : [[], [], [], [], null];
  const scannersByExam = groupBy(scanners, (s) => s.examId);
  const evaluatorsByExam = groupBy(evaluators, (e) => e.examId);
  const publishedByExam = new Map(published.map((p) => [p.examId, p]));
  const claimsByExam = new Map(claims.map((c) => [c.examId, { total: Number(c.total) || 0, open: Number(c.open) || 0 }]));
  const now = Date.now();
  const crossCheck = await crossCheckStates(instituteId, examIds);

  const people = Array.from(new Set([...scanners.map((s) => s.scannerId), ...evaluators.map((e) => e.teacherId)]));
  const names = people.length
    ? new Map((await UserModal.findAll({ where: { userId: { [Op.in]: people } }, attributes: ["userId", "userName"] })).map((u) => [u.userId, u.userName]))
    : new Map<string, string>();

  // The exams of one class share its students and section names: read once for the page. The
  // rosters (each a few queries) are built a few at a time, not a page's worth at once.
  // Their sheets, absent marks and AI marks come in three queries for the whole page.
  const studentsByPlace = new Map<string, Promise<RosterStudent[]>>();
  const namesByClass = new Map<string, Promise<ClassSections>>();
  const batch = rosterBatch(exams);
  const rosterOf = (exam: any) => {
    const place = `${exam.sessionId ?? ""}|${exam.classId ?? ""}|${exam.sectionId ?? ""}`;
    if (!studentsByPlace.has(place)) studentsByPlace.set(place, studentsForExam(exam));
    const cls = String(exam.classId ?? "");
    if (!namesByClass.has(cls)) namesByClass.set(cls, classSections(exam));
    return buildRoster(exam, { students: studentsByPlace.get(place), names: namesByClass.get(cls), data: batch.of(exam) });
  };

  const rows = await mapLimit(
    exams,
    6,
    async (exam: any) => {
      const roster = await rosterOf(exam);
      const examScanners = scannersByExam.get(exam.examId) ?? [];
      const examEvaluators = evaluatorsByExam.get(exam.examId) ?? [];
      const scan = scanState(roster, examScanners);
      const review = reviewState(roster, examEvaluators);
      const paperApproved = PAPER_APPROVED_STATUSES.includes(exam.status);
      const publishedRow = publishedByExam.get(exam.examId) ?? null;
      const publishedAt = publishedRow?.publishedAt ?? null;
      const check = crossCheck.byExam.get(exam.examId);
      const crossCheckCovered = crossCheck.covers(exam.subjectId);
      const crossCheckWaiting = crossCheckCovered && review.reviewed && !publishedAt && (!check || check.pending > 0);
      const scannerView = (s: ExamScannerAssignment) => ({ scannerId: s.scannerId, name: names.get(s.scannerId) ?? "", status: s.status, assignedAt: s.createdAt, completedAt: s.completedAt });
      const evaluatorView = (e: EvaluationAssignment) => ({ teacherId: e.teacherId, name: names.get(e.teacherId) ?? "", assignedAt: e.createdAt, reviewedAt: e.reviewedAt });
      return {
        examId: exam.examId,
        examType: exam.examType,
        examDate: exam.examDate,
        examTime: exam.examTime ?? null,
        status: exam.status,
        sessionId: exam.sessionId,
        classId: exam.classId,
        sectionId: exam.sectionId ?? null,
        subjectId: exam.subjectId,
        teacherId: exam.teacherId,
        totalMarks: exam.totalMarks,
        passingMarks: exam.passingMarks,
        duration: exam.duration ?? null,
        instructions: exam.instructions ?? null,
        className: exam.class?.className ?? "",
        sectionName: exam.section?.sectionName ?? "",
        subjectName: exam.subject?.subjectName ?? "",
        sessionName: exam.session?.sessionName ?? "",
        paperSetter: exam.teacher?.userName ?? "",
        stage: stageOf({ paperApproved, scannerAssigned: examScanners.length > 0, reviewed: review.reviewed, published: Boolean(publishedAt), scanDone: scan.done, crossCheckWaiting }),
        // The policy covers this exam's subject: its round (null until it starts).
        crossCheck: crossCheckCovered
          ? { started: Boolean(check), total: check?.total ?? 0, pending: check?.pending ?? 0, changed: check?.changed ?? 0, checkerId: check?.checkerId ?? null }
          : null,
        counts: roster.counts,
        // The whole exam at a glance: everyone on it (names joined), done only when every section is.
        scanner: examScanners.length
          ? {
              ...scannerView(examScanners[0]),
              name: [...new Set(examScanners.map((s) => names.get(s.scannerId) ?? ""))].filter(Boolean).join(", "),
              status: scan.done ? SCAN_STATUS.COMPLETED : SCAN_STATUS.ASSIGNED,
              completedAt: scan.done ? latest(examScanners.map((s) => s.completedAt)) : null,
            }
          : null,
        evaluator: examEvaluators.length
          ? {
              ...evaluatorView(examEvaluators[0]),
              name: [...new Set(examEvaluators.map((e) => names.get(e.teacherId) ?? ""))].filter(Boolean).join(", "),
              reviewedAt: review.reviewedAt,
            }
          : null,
        // Section by section: who scans and evaluates it, and how far each has got.
        sections: scan.sections.map((s, i) => ({
          sectionId: s.sectionId,
          sectionName: s.sectionName,
          counts: s.counts,
          scanDone: s.done,
          scanner: s.scanner ? scannerView(s.scanner) : null,
          evaluator: review.sections[i].evaluator ? evaluatorView(review.sections[i].evaluator as EvaluationAssignment) : null,
        })),
        publishedAt,
        // Whether the recheck policy lets students claim on this exam (on, and its type and subject chosen).
        recheckOffered: settings ? recheckCovers(settings.recheckPolicy, exam.examType, exam.subjectId) : true,
        // Published: until when students can claim a recheck, and the claims made so far.
        recheckWindow: publishedRow && settings ? windowView(publishedRow, settings.recheckPolicy.days, now) : null,
        claims: publishedRow ? (claimsByExam.get(exam.examId) ?? { total: 0, open: 0 }) : null,
        createdAt: exam.createdAt,
      };
    }
  );

  return { exams: rows, pagination: pageInfo(count, page, limit), recheckPolicy: settings?.recheckPolicy ?? null };
};

/**
 * How many exams each session has, per exam type: the workspace's session and exam picker
 * shows these without loading every exam (each with its roster) of every session.
 */
const examCounts = async (admin: any) => {
  const rows = (await Exam.findAll({
    where: { instituteId: admin.instituteId, isDeleted: false },
    attributes: ["sessionId", "examType", [sequelize.fn("COUNT", sequelize.col("id")), "count"]],
    group: ["sessionId", "examType"],
    raw: true,
  })) as unknown as { sessionId: string | null; examType: string | null; count: string | number }[];
  return { counts: rows.map((r) => ({ sessionId: r.sessionId ?? null, examType: r.examType ?? null, count: Number(r.count) || 0 })) };
};

/** Every step of one exam with its timestamp — the "process time" view. */
/** When a cross-check finished; null while it runs, or before it starts. */
const crossCheckDoneAt = (cc: CrossCheckState | null): Date | null => (cc?.status === "done" ? (cc.completedAt ?? cc.startedAt) : null);

/** Under the cross-check step: how far it has got. */
const crossCheckDetail = (cc: CrossCheckState | null): string | null => {
  if (!cc) return null;
  const papers = (n: number) => `${n} ${n === 1 ? "paper" : "papers"}`;
  if (cc.status === "done") {
    if (!cc.total) return "No paper needed a check";
    return cc.changed ? `${papers(cc.total)} checked, ${cc.changed} changed` : `${papers(cc.total)} checked, none changed`;
  }
  return `${cc.total - cc.pending} of ${papers(cc.total)} checked`;
};

/** "2 of 3 sections done", under a step of an exam with more than one section. */
const sectionsDetail = (flags: boolean[], word: string) =>
  flags.length > 1 ? `${flags.filter(Boolean).length} of ${flags.length} sections ${word}` : null;

const getTimeline = async (user: any, examId: string) => {
  const exam = await requireExam(user.instituteId, examId);
  const [papers, scanners, evaluators, firstResult, rechecks, roster, { covers, byExam }, settings] = await Promise.all([
    QuestionPaper.findAll({ where: { examId: exam.examId }, attributes: ["paperSet", "status", "submittedAt", "approvedAt", "createdAt"] }),
    ExamScannerAssignment.findAll({ where: { examId: exam.examId }, order: [["createdAt", "ASC"]] }),
    EvaluationAssignment.findAll({ where: { examId: exam.examId }, order: [["createdAt", "ASC"]] }),
    StudentResult.findOne({ where: { examId: exam.examId, isDeleted: false }, order: [["publishedAt", "ASC"]] }),
    RecheckRequest.count({ where: { examId: exam.examId } }),
    buildRoster(exam),
    crossCheckStates(exam.instituteId, [exam.examId]),
    settingsOf(exam.instituteId),
  ]);
  // Once published: until when students can claim a recheck (done when the window has closed).
  const policy = settings.recheckPolicy;
  const offered = recheckCovers(policy, exam.examType, exam.subjectId);
  const window = firstResult ? windowView(firstResult, policy.days) : null;
  const claimsText = `${rechecks} claim${rechecks === 1 ? "" : "s"}`;
  const daysText = `${policy.days} day${policy.days === 1 ? "" : "s"}`;
  // Not offered (claims off, or this exam not chosen): the step shows only for an exam that
  // had claims (made while it was offered).
  const recheckStep = !offered
    ? rechecks
      ? {
          key: "RECHECK_WINDOW_CLOSED",
          label: "Recheck claims closed",
          at: null,
          detail: `${policy.enabled ? "Rechecks are no longer offered on this exam" : "Recheck claims are turned off"} · ${claimsText} made before`,
        }
      : null
    : {
        key: "RECHECK_WINDOW_CLOSED",
        label: "Recheck claims closed",
        at: window && !window.open ? window.closesAt : null,
        detail: !window ? `Students can claim for ${daysText} after publishing` : window.open ? `Open until ${deadlineText(new Date(window.closesAt))} · ${claimsText} so far` : claimsText,
      };
  const first = (dates: (Date | null | undefined)[]) =>
    dates.filter(Boolean).sort((a, b) => new Date(a as Date).getTime() - new Date(b as Date).getTime())[0] ?? null;
  const activeScans = scanners.filter((s) => s.isActive);
  const activeEvals = evaluators.filter((e) => e.isActive);
  const scan = scanState(roster, activeScans);
  const review = reviewState(roster, activeEvals);
  const sectionNameOf = new Map(roster.sections.map((s) => [sectionKey(s.sectionId), s.sectionName]));

  // The cross-check step: shown when the policy covers the subject, or when the exam had one.
  // It stays out for schools that never cross-checked, and for exams published before it.
  const cc = byExam.get(exam.examId) ?? null;
  const crossCheckStep = !cc && (!covers(exam.subjectId) || firstResult) ? null : { key: "CROSS_CHECK", label: "Cross-checked by a second teacher", at: crossCheckDoneAt(cc), detail: crossCheckDetail(cc) };

  const steps = [
    { key: "CREATED", label: "Exam created and assigned to the subject teacher", at: exam.createdAt, detail: null },
    { key: "PAPER_SUBMITTED", label: "Question paper and model answer submitted", at: first(papers.map((p) => p.submittedAt)), detail: null },
    { key: "PAPER_APPROVED", label: "Approved by admin", at: first(papers.map((p) => p.approvedAt)), detail: null },
    { key: "SCANNER_ASSIGNED", label: "Scanner assigned", at: first(activeScans.map((s) => s.createdAt)), detail: sectionsDetail(scan.sections.map((s) => Boolean(s.scanner)), "assigned") },
    {
      key: "SCAN_COMPLETED",
      label: "All answer sheets uploaded / absentees marked",
      at: scan.done ? latest(activeScans.map((s) => s.completedAt)) ?? first(activeScans.map((s) => s.createdAt)) : null,
      detail: sectionsDetail(scan.sections.map((s) => s.done), "done"),
    },
    { key: "EVALUATOR_ASSIGNED", label: "Evaluator assigned", at: first(activeEvals.map((e) => e.createdAt)), detail: sectionsDetail(review.sections.map((s) => Boolean(s.evaluator)), "assigned") },
    { key: "EVALUATION_REVIEWED", label: "Evaluation completed and reviewed", at: review.reviewedAt, detail: sectionsDetail(review.sections.map((s) => Boolean(s.evaluator?.reviewedAt)), "reviewed") },
    ...(crossCheckStep ? [crossCheckStep] : []),
    { key: "RESULTS_PUBLISHED", label: "Results published to students", at: firstResult?.publishedAt ?? null, detail: null },
    ...(recheckStep ? [recheckStep] : []),
  ];
  return {
    examId: exam.examId,
    label: examLabel(exam),
    status: exam.status,
    counts: roster.counts,
    rechecks,
    recheckWindow: offered ? window : null,
    recheckOffered: offered,
    recheckPolicy: policy,
    steps,
    history: {
      scanners: scanners.map((s) => ({
        scannerId: s.scannerId,
        sectionId: s.sectionId,
        sectionName: sectionNameOf.get(sectionKey(s.sectionId)) ?? "",
        status: s.status,
        isActive: s.isActive,
        assignedAt: s.createdAt,
        completedAt: s.completedAt,
        unassignedAt: s.unassignedAt,
      })),
      evaluators: evaluators.map((e) => ({
        teacherId: e.teacherId,
        sectionId: e.sectionId,
        sectionName: sectionNameOf.get(sectionKey(e.sectionId)) ?? "",
        isActive: e.isActive,
        assignedAt: e.createdAt,
        reviewedAt: e.reviewedAt,
        unassignedAt: e.unassignedAt,
      })),
    },
  };
};

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN — scanner assignment
// ═════════════════════════════════════════════════════════════════════════════

/** Active scanner accounts of the institute, with how many exams each is scanning. */
const listScanners = async (admin: any, examId: string) => {
  const instituteId = admin.instituteId;
  const exam = await requireExam(instituteId, examId);
  const scannerRole = await Role.findOne({ where: { role: "SCANNER" }, attributes: ["id"] });
  const [scanners, load, current, sections] = await Promise.all([
    scannerRole
      ? UserModal.findAll({
          where: { instituteId, roleId: scannerRole.id, status: 1, isDeleted: false },
          attributes: ["userId", "userName", "emailId"],
          order: [["userName", "ASC"]],
        })
      : [],
    ExamScannerAssignment.findAll({
      where: { instituteId, isActive: true, status: SCAN_STATUS.ASSIGNED },
      attributes: ["scannerId", [sequelize.fn("COUNT", sequelize.col("id")), "count"]],
      group: ["scannerId"],
      raw: true,
    }) as unknown as Promise<{ scannerId: string; count: string }[]>,
    activeScanners(exam.examId),
    sectionsOfExam(exam),
  ]);
  const loadById = new Map(load.map((l) => [l.scannerId, Number(l.count) || 0]));
  const currentBySection = new Map(current.map((c) => [sectionKey(c.sectionId), c]));
  const nameOf = new Map((scanners as any[]).map((s) => [s.userId, s.userName]));
  const onExam = new Set(current.map((c) => c.scannerId));
  return {
    exam: { examId: exam.examId, label: examLabel(exam), wholeClass: !exam.sectionId },
    // Each section of the exam and who scans it now.
    sections: sections.map((s) => {
      const c = currentBySection.get(sectionKey(s.sectionId));
      return {
        sectionId: s.sectionId,
        sectionName: s.sectionName,
        students: s.students,
        scanner: c ? { scannerId: c.scannerId, name: nameOf.get(c.scannerId) ?? "", status: c.status, assignedAt: c.createdAt } : null,
      };
    }),
    current: current[0] ? { scannerId: current[0].scannerId, status: current[0].status, assignedAt: current[0].createdAt } : null,
    scanners: (scanners as any[])
      .map((s) => ({
        userId: s.userId,
        userName: s.userName,
        emailId: s.emailId,
        // Sections still to finish, across exams (each section is a piece of work).
        openExams: loadById.get(s.userId) ?? 0,
        isCurrent: onExam.has(s.userId),
      }))
      .sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.openExams - b.openExams || a.userName.localeCompare(b.userName)),
  };
};

/**
 * Gives the upload of some sections of the exam (`sectionIds`; all of them when it names
 * none) to a scanner. Giving a section to the scanner who already has it re-opens it if it
 * was completed (e.g. a late sheet turned up); a section another scanner had moves over.
 */
const assignScanner = async (admin: any, examId: string, body: any) => {
  const instituteId = admin.instituteId;
  const scannerId = clean(body?.scannerId);
  const note = clean(body?.note).slice(0, 500) || null;
  if (!scannerId) throw new ApiError(httpStatus.BAD_REQUEST, "Choose a scanner.");

  const exam = await requireExam(instituteId, examId);
  if (!(await isPaperApproved(exam))) {
    throw new ApiError(httpStatus.BAD_REQUEST, "The question paper must be approved before answer sheets can be scanned.");
  }
  const scannerRole = await Role.findOne({ where: { role: "SCANNER" }, attributes: ["id"] });
  const scanner = await UserModal.findOne({
    where: { userId: scannerId, instituteId, roleId: scannerRole?.id ?? -1, status: 1, isDeleted: false },
    attributes: ["userId", "userName"],
  });
  if (!scanner) throw new ApiError(httpStatus.BAD_REQUEST, "That scanner account is not active in your institute.");

  const wanted = pickSections(await sectionsOfExam(exam), body?.sectionIds);

  const given: string[] = []; // sections new to this scanner
  const reopened: string[] = []; // sections of theirs that were completed and open again
  const movedFrom = new Map<string, string[]>(); // previous scanner → their sections that moved
  const rows = await sequelize.transaction(async (t) => {
    // Lock the exam row so publish / assign can't interleave.
    await Exam.findOne({ where: { examId: exam.examId }, transaction: t, lock: t.LOCK.UPDATE });
    if (await publishedCount(exam.examId, t)) {
      throw new ApiError(httpStatus.CONFLICT, "Results of this exam are already published. Unpublish them first.");
    }
    const out: ExamScannerAssignment[] = [];
    for (const section of wanted) {
      const previous = await scannerOfSection(exam.examId, section.sectionId, t, true);
      if (previous?.scannerId === scannerId) {
        const wasDone = previous.status === SCAN_STATUS.COMPLETED;
        await previous.update(
          { note, assignedBy: admin.userId, status: SCAN_STATUS.ASSIGNED, completedAt: null, completedBy: null },
          { transaction: t }
        );
        // Re-opening here answers the scanner's open request, if they had asked.
        if (wasDone) {
          reopened.push(section.sectionName);
          await settleOpenReopen(previous.assignmentId, admin.userId, true, "Re-opened under Scanning.", t);
        }
        out.push(previous);
        continue;
      }
      if (previous) {
        movedFrom.set(previous.scannerId, [...(movedFrom.get(previous.scannerId) ?? []), section.sectionName]);
        await previous.update({ isActive: false, unassignedAt: new Date() }, { transaction: t });
        await settleOpenReopen(previous.assignmentId, admin.userId, false, "The section was given to another scanner.", t);
      }
      out.push(
        await ExamScannerAssignment.create(
          { assignmentId: newId("scannerAssignment"), instituteId, examId: exam.examId, sectionId: section.sectionId, scannerId, assignedBy: admin.userId, note },
          { transaction: t }
        )
      );
      given.push(section.sectionName);
    }

    await notifyAll(
      [
        ...(given.length
          ? [
              {
                instituteId,
                userId: scannerId,
                type: "SCAN_ASSIGNED",
                title: "Answer sheets to upload",
                message: `Upload the answer sheets of ${workLabel(exam, given)}. Mark students without a sheet as absent, then mark the upload complete.`,
                referenceId: exam.examId,
              },
            ]
          : []),
        ...[...movedFrom].map(([userId, names]) => ({
          instituteId,
          userId,
          type: "SCAN_UNASSIGNED",
          title: "Scanning reassigned",
          message: `Uploading for ${workLabel(exam, names)} was given to another scanner.`,
          referenceId: exam.examId,
        })),
      ],
      t
    );
    return out;
  });

  if (reopened.length) {
    await notifyAll([
      { instituteId, userId: scannerId, type: "SCAN_REOPENED", title: "Upload re-opened", message: `The admin re-opened uploading for ${workLabel(exam, reopened)}.`, referenceId: exam.examId },
    ]);
  }
  refreshHomes(instituteId);
  return {
    examId: exam.examId,
    scannerId,
    status: rows[0]?.status ?? SCAN_STATUS.ASSIGNED,
    assignedAt: rows[0]?.createdAt ?? null,
    sections: rows.map((r) => ({ sectionId: r.sectionId, status: r.status, assignedAt: r.createdAt })),
  };
};

/** The sections a removal names: `sectionIds` (several), `sectionId` (one; "" = students without a section) or null for every section. */
export const sectionsToRemove = (query: any): Set<string> | null => {
  if (Array.isArray(query?.sectionIds)) return new Set(query.sectionIds.map((s: unknown) => sectionKey(s as string | null)));
  return query && Object.prototype.hasOwnProperty.call(query, "sectionId") ? new Set([sectionKey(query.sectionId)]) : null;
};

/**
 * Takes the scanner off one section (`?sectionId=`, "" = students without a section), off several
 * (`sectionIds`, POST …/scanner/remove: one change, one notice per scanner) or off every section.
 */
const unassignScanner = async (admin: any, examId: string, query: any = {}) => {
  const instituteId = admin.instituteId;
  const exam = await requireExam(instituteId, examId);
  const only = sectionsToRemove(query);
  const nameOf = new Map((await sectionsOfExam(exam)).map((s) => [sectionKey(s.sectionId), s.sectionName]));
  const removed = await sequelize.transaction(async (t) => {
    const active = (await activeScanners(exam.examId, t, true)).filter((a) => only === null || only.has(sectionKey(a.sectionId)));
    if (!active.length) throw new ApiError(httpStatus.NOT_FOUND, only === null ? "No scanner is assigned to this exam." : "No scanner is assigned to that section.");
    const byScanner = new Map<string, string[]>();
    for (const a of active) {
      await a.update({ isActive: false, unassignedAt: new Date() }, { transaction: t });
      await settleOpenReopen(a.assignmentId, admin.userId, false, "The scanner was removed from this section.", t);
      byScanner.set(a.scannerId, [...(byScanner.get(a.scannerId) ?? []), nameOf.get(sectionKey(a.sectionId)) ?? ""]);
    }
    await notifyAll(
      [...byScanner].map(([userId, names]) => ({
        instituteId,
        userId,
        type: "SCAN_UNASSIGNED",
        title: "Scanning unassigned",
        message: `You no longer upload sheets for ${workLabel(exam, names)}.`,
        referenceId: exam.examId,
      })),
      t
    );
    return active;
  });
  refreshHomes(instituteId);
  return { examId: exam.examId, scannerId: removed[0].scannerId, removed: removed.length };
};

// ═════════════════════════════════════════════════════════════════════════════
// SCANNER — assigned exams, roster, absentees, completion
// ═════════════════════════════════════════════════════════════════════════════

/**
 * The scanner's own active assignments (admins see every active one), one per exam section:
 * a whole-class exam given in sections is that many pieces of work. `sessionId` keeps one
 * session's exams.
 */
const myScanExams = async (user: any, query: any) => {
  const instituteId = user.instituteId;
  const { page, limit, offset } = paging(query, 10);
  const where: any = { instituteId, isActive: true };
  if (!isAdmin(user)) where.scannerId = user.userId;
  const status = clean(query?.status).toUpperCase();
  if (status === SCAN_STATUS.ASSIGNED || status === SCAN_STATUS.COMPLETED) where.status = status;
  const sessionId = clean(query?.sessionId);
  if (sessionId) {
    const inSession = await Exam.findAll({ where: { instituteId, sessionId, isDeleted: false }, attributes: ["examId"], raw: true });
    where.examId = { [Op.in]: inSession.map((e: any) => e.examId) };
  }

  const { rows, count } = await ExamScannerAssignment.findAndCountAll({ where, order: [["status", "DESC"], ["createdAt", "DESC"]], limit, offset });
  const exams = rows.length
    ? await Exam.findAll({ where: { examId: { [Op.in]: rows.map((r) => r.examId) }, isDeleted: false }, include: EXAM_INCLUDES })
    : [];
  const examById = new Map(exams.map((e: any) => [e.examId, e]));
  // One roster per exam, however many of its sections are on this page.
  const rosters = new Map<string, Promise<Roster>>();
  const rosterOf = (exam: any) => {
    if (!rosters.has(exam.examId)) rosters.set(exam.examId, buildRoster(exam));
    return rosters.get(exam.examId) as Promise<Roster>;
  };

  const items = await Promise.all(
    rows.map(async (a) => {
      const exam: any = examById.get(a.examId);
      if (!exam) return null;
      const section = (await rosterOf(exam)).sections.find((s) => sectionKey(s.sectionId) === sectionKey(a.sectionId));
      const sectionName = section?.sectionName ?? (sectionKey(a.sectionId) === sectionKey(exam.sectionId) ? exam.section?.sectionName ?? "" : "");
      return {
        examId: exam.examId,
        assignmentId: a.assignmentId,
        label: workLabel(exam, [sectionName]),
        examType: exam.examType,
        examDate: exam.examDate,
        classId: exam.classId,
        className: exam.class?.className ?? "",
        // The section this piece of work covers (for a whole-class exam: one of its sections).
        sectionId: a.sectionId ?? exam.sectionId ?? null,
        sectionName,
        wholeClass: !exam.sectionId,
        subjectId: exam.subjectId,
        subjectName: exam.subject?.subjectName ?? "",
        sessionName: exam.session?.sessionName ?? "",
        totalMarks: exam.totalMarks,
        scanStatus: a.status,
        assignedAt: a.createdAt,
        completedAt: a.completedAt,
        note: a.note,
        counts: scanCountsFor(user, section?.counts ?? countsOf([])),
      };
    })
  );
  const list = items.filter(Boolean) as NonNullable<(typeof items)[number]>[];
  // The scanner sees where their re-open request for each section stands.
  if (!isAdmin(user)) {
    const requests = await latestReopenRequests(list.map((e) => e.assignmentId), user.userId);
    return { exams: list.map((e) => ({ ...e, reopenRequest: reopenInfo(requests.get(e.assignmentId)) })), pagination: pageInfo(count, page, limit) };
  }
  return { exams: list, pagination: pageInfo(count, page, limit) };
};

/**
 * What of this exam the requester may work on. A scanner: the sections given to them, or the
 * one they name (`sectionId`, "" = students without a section). An admin: every section, or
 * the one they name. `scope` is the section keys in view (null: the whole exam) and
 * `assignments` the active scanner rows of those sections.
 */
/** The exam's students and class sections, read once and shared by everything that needs them. */
export interface ExamBasics {
  students: Promise<RosterStudent[]>;
  names: Promise<ClassSections>;
}

/**
 * Who may scan what in an exam: the exam, its sections, the requester's assignments in view
 * and the sections in view (`scope`, null = all). Each database read is a round trip, so they
 * go in two waves rather than one after another:
 *   1. the exam and its active scanners (by the id asked for; nothing is sent before the checks)
 *   2. the students and class sections, whether results are out (writes), and `alongside`:
 *      the caller's own reads, started as soon as the requester is known to scan this exam,
 *      sharing those students and class sections. Its result comes back as `extra`.
 */
const requireScanAccess = async <X = undefined>(
  user: any,
  examId: string,
  sectionRaw: unknown,
  { forWrite, alongside }: { forWrite: boolean; alongside?: (exam: any, basics: ExamBasics, mine: ExamScannerAssignment[]) => Promise<X> }
) => {
  const [exam, all] = await Promise.all([requireExam(user.instituteId, examId), activeScanners(clean(examId))]);
  const mine = isAdmin(user) ? all : all.filter((a) => a.scannerId === user.userId);
  if (!isAdmin(user) && !mine.length) throw new ApiError(httpStatus.FORBIDDEN, "This exam is not assigned to you for scanning.");

  const basics: ExamBasics = { students: studentsForExam(exam), names: classSections(exam) };
  const [sections, extra, published] = await Promise.all([
    Promise.all([basics.students, basics.names]).then(([students, names]) => sectionsOfExam(exam, students, names)),
    alongside ? alongside(exam, basics, mine) : (Promise.resolve(undefined) as Promise<X | undefined>),
    forWrite ? publishedCount(exam.examId) : Promise.resolve(0),
  ]);

  const named = sectionRaw !== undefined && sectionRaw !== null;
  const key = named ? sectionKey(sectionRaw as string) : "";
  if (named && !sections.some((s) => sectionKey(s.sectionId) === key)) throw new ApiError(httpStatus.NOT_FOUND, "That section isn't part of this exam.");
  if (!isAdmin(user) && named && !mine.some((a) => sectionKey(a.sectionId) === key)) {
    throw new ApiError(httpStatus.FORBIDDEN, "This section of the exam is not assigned to you for scanning.");
  }
  const scope: string[] | null = named ? [key] : isAdmin(user) ? null : mine.map((a) => sectionKey(a.sectionId));
  const assignments = mine.filter((a) => scope === null || scope.includes(sectionKey(a.sectionId)));
  if (forWrite && published) {
    throw new ApiError(httpStatus.CONFLICT, "Results of this exam are already published.");
  }
  return { exam, sections, assignments, scope, extra: extra as X, basics };
};

/** Throws if uploading for any of these sections (keys) is marked complete. */
const assertSectionsOpen = (exam: any, assignments: ExamScannerAssignment[], sections: ExamSection[], keys: Iterable<string>) => {
  const wanted = new Set(keys);
  const closed = assignments.find((a) => wanted.has(sectionKey(a.sectionId)) && a.status === SCAN_STATUS.COMPLETED);
  if (closed) {
    const section = sections.find((s) => sectionKey(s.sectionId) === sectionKey(closed.sectionId));
    const where = section ? sectionText(exam, section) : "";
    throw new ApiError(httpStatus.CONFLICT, `Uploading for ${where || "this exam"} is marked complete. Ask the admin to re-open it.`);
  }
};

/**
 * A sheet's scan quality as the roster sends it: the flag, why, and only the pages that are poor
 * (the screens name those and nothing else). A 20-page sheet that scanned well sends no pages.
 */
const listQuality = (q: RosterRow["quality"]) => (q ? { ...q, pages: (q.pages ?? []).filter((p) => p.flag === "warn" || p.flag === "low") } : null);

/**
 * The scanner's page of one exam. Two round trips for a scanner, three for an admin: the roster
 * (sheets, absences) and the scanner's re-open requests are read alongside the access check,
 * reusing its students and class sections; the AI evaluations are read for the admin only.
 */
const scanRoster = async (user: any, examId: string, query: any = {}) => {
  const admin = isAdmin(user);
  const { exam, sections, assignments, scope, extra } = await requireScanAccess(user, examId, query?.sectionId, {
    forWrite: false,
    alongside: (exam, basics, mine) =>
      Promise.all([
        buildRoster(exam, { students: basics.students, names: basics.names, evaluations: admin }),
        admin ? Promise.resolve(new Map<string, ScanReopenRequest>()) : latestReopenRequests(mine.map((a) => a.assignmentId), user.userId),
      ]),
  });
  // Read for every section the requester has; narrowed now that the section asked for is checked.
  const roster = narrowRoster(extra[0], scope);
  const requests = extra[1];
  const inView = sections.filter((s) => scope === null || scope.includes(sectionKey(s.sectionId)));
  // One section in view (a section exam, or one tab of a whole-class exam): its own state.
  const single = inView.length === 1 ? inView[0] : null;
  const one = single ? assignments.find((a) => sectionKey(a.sectionId) === sectionKey(single.sectionId)) ?? null : null;
  const allDone = assignments.length > 0 && assignments.every((a) => a.status === SCAN_STATUS.COMPLETED);
  return {
    exam: {
      examId: exam.examId,
      label: workLabel(exam, inView.map((s) => s.sectionName)),
      classId: exam.classId,
      className: exam.class?.className ?? "",
      sectionId: single ? single.sectionId : exam.sectionId,
      sectionName: single ? single.sectionName : exam.section?.sectionName ?? "",
      wholeClass: !exam.sectionId,
      subjectId: exam.subjectId,
      subjectName: exam.subject?.subjectName ?? "",
      examType: exam.examType,
      sessionName: exam.session?.sessionName ?? "",
      scanStatus: one ? one.status : assignments.length ? (allDone ? SCAN_STATUS.COMPLETED : SCAN_STATUS.ASSIGNED) : null,
      completedAt: one ? one.completedAt : allDone ? latest(assignments.map((a) => a.completedAt)) : null,
      // The scanner's latest request to re-open it (scanner staff only).
      reopenRequest: one ? reopenInfo(requests.get(one.assignmentId)) : null,
    },
    // The sections in view, each with its own upload state: the tabs of the scanner's page.
    sections: inView.map((s) => {
      const a = assignments.find((x) => sectionKey(x.sectionId) === sectionKey(s.sectionId));
      return {
        sectionId: s.sectionId,
        sectionName: s.sectionName,
        students: s.students,
        scanStatus: a?.status ?? null,
        completedAt: a?.completedAt ?? null,
        reopenRequest: a ? reopenInfo(requests.get(a.assignmentId)) : null,
        counts: scanCountsFor(user, roster.sections.find((x) => sectionKey(x.sectionId) === sectionKey(s.sectionId))?.counts ?? countsOf([])),
      };
    }),
    rows: roster.rows.map((r) => ({
      studentId: r.studentId,
      // Scanners see the name masked (as in the teacher panel); the roll number stays visible.
      name: isAdmin(user) ? r.name : maskName(r.name),
      rollNo: r.rollNo,
      sectionId: r.sectionId,
      sectionName: r.sectionName,
      state: r.state,
      sheetId: r.sheetId,
      fileName: r.fileName,
      uploadedAt: r.uploadedAt,
      absentMarkedAt: r.absentMarkedAt,
      // Everyone sees a poor scan: the scanner to rescan it, the admin to know the AI marks need a look.
      quality: listQuality(r.quality),
      // Marks are for the admin; the scanner only needs to know a sheet is in.
      ...(isAdmin(user) ? { evaluationId: r.evaluationId, evaluationStatus: r.evaluationStatus, score: r.score } : {}),
    })),
    counts: scanCountsFor(user, roster.counts),
  };
};

/** Marks (absent=true) or un-marks students as absent. Students with a sheet can't be absent. */
const setAttendance = async (user: any, examId: string, body: any) => {
  const studentIds: string[] = Array.isArray(body?.studentIds) ? body.studentIds.map(clean).filter(Boolean) : [];
  const absent = body?.absent !== false && body?.absent !== "false";
  const note = clean(body?.note).slice(0, 500) || null;
  if (!studentIds.length) throw new ApiError(httpStatus.BAD_REQUEST, "Choose at least one student.");
  if (studentIds.length > 500) throw new ApiError(httpStatus.BAD_REQUEST, "Too many students in one request.");

  const { exam, sections, assignments, scope } = await requireScanAccess(user, examId, body?.sectionId, { forWrite: true });
  const roster = await buildRoster(exam, { sections: scope });
  const byStudent = new Map(roster.rows.filter((r) => r.studentId).map((r) => [r.studentId as string, r]));

  const unknown = studentIds.filter((id) => !byStudent.has(id));
  if (unknown.length) {
    throw new ApiError(httpStatus.BAD_REQUEST, `${unknown.length} of the chosen students ${scope ? "aren't in your sections of this exam" : "don't sit this exam"}.`);
  }
  assertSectionsOpen(exam, assignments, sections, studentIds.map((id) => sectionKey(byStudent.get(id)?.sectionId)));
  const withSheet = studentIds.filter((id) => byStudent.get(id)?.state === "UPLOADED");
  if (absent && withSheet.length) {
    const rolls = withSheet.map((id) => byStudent.get(id)?.rollNo).join(", ");
    throw new ApiError(httpStatus.CONFLICT, `Roll ${rolls} already ${withSheet.length === 1 ? "has" : "have"} an uploaded sheet, so can't be marked absent.`);
  }

  const status = absent ? ATTENDANCE_STATUS.ABSENT : ATTENDANCE_STATUS.PRESENT;
  await sequelize.transaction(async (t) => {
    const existing = await ExamAttendance.findAll({
      where: { examId: exam.examId, studentId: { [Op.in]: studentIds } },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const existingByStudent = new Map(existing.map((e) => [e.studentId, e]));
    for (const studentId of studentIds) {
      const row = existingByStudent.get(studentId);
      if (row) {
        await row.update({ status, markedBy: user.userId, note }, { transaction: t });
      } else if (absent) {
        await ExamAttendance.create(
          {
            attendanceId: newId("attendance"),
            instituteId: exam.instituteId,
            examId: exam.examId,
            studentId,
            rollNo: byStudent.get(studentId)?.rollNo ?? "",
            status,
            markedBy: user.userId,
            note,
          },
          { transaction: t }
        );
      }
    }
  });

  return { examId: exam.examId, updated: studentIds.length, absent, counts: scanCountsFor(user, (await buildRoster(exam, { sections: scope })).counts) };
};

/**
 * Scanner marks the upload of a section done (`sectionId`; without it, every open section of
 * theirs); allowed only when every student in it has a sheet or is absent.
 */
const completeScan = async (user: any, examId: string, body: any = {}) => {
  const { exam, assignments, scope } = await requireScanAccess(user, examId, body?.sectionId, { forWrite: true });
  const open = assignments.filter((a) => a.status !== SCAN_STATUS.COMPLETED);
  if (!open.length) throw new ApiError(httpStatus.CONFLICT, "Uploading is already marked complete.");
  const roster = await buildRoster(exam, { sections: scope });
  const sectionOf = (a: ExamScannerAssignment) => roster.sections.find((s) => sectionKey(s.sectionId) === sectionKey(a.sectionId));
  for (const a of open) {
    const section = sectionOf(a);
    const where = section ? sectionText(exam, section) : "";
    const counts = section?.counts ?? countsOf([]);
    if (counts.total === 0) {
      throw new ApiError(httpStatus.BAD_REQUEST, `${where ? `${where[0].toUpperCase()}${where.slice(1)} has` : "This exam has"} no students and no uploaded sheets yet.`);
    }
    if (counts.pending > 0) {
      throw new ApiError(
        httpStatus.CONFLICT,
        `${where ? `In ${where}, ` : ""}${counts.pending} student${counts.pending === 1 ? " has" : "s have"} neither a sheet nor an absent mark. Upload or mark them first.`
      );
    }
  }

  const evaluators = await activeEvaluators(exam.examId);
  const completedAt = new Date();
  await sequelize.transaction(async (t) => {
    const done: ExamScannerAssignment[] = [];
    for (const a of open) {
      const row = await scannerOfSection(exam.examId, a.sectionId, t, true);
      if (!row || row.assignmentId !== a.assignmentId) throw new ApiError(httpStatus.CONFLICT, "This section was just given to another scanner. Reload the page.");
      if (row.status === SCAN_STATUS.COMPLETED) continue;
      await row.update({ status: SCAN_STATUS.COMPLETED, completedAt, completedBy: user.userId }, { transaction: t });
      done.push(row);
    }
    if (!done.length) throw new ApiError(httpStatus.CONFLICT, "Uploading is already marked complete.");

    const names = done.map((a) => sectionOf(a)?.sectionName ?? "");
    const counts = done.map((a) => sectionOf(a)?.counts ?? countsOf([]));
    const uploaded = counts.reduce((n, c) => n + c.uploaded, 0);
    const absent = counts.reduce((n, c) => n + c.absent, 0);
    const summary = `${uploaded} sheet${uploaded === 1 ? "" : "s"}, ${absent} absent`;
    const adminIds = [...done.map((a) => a.assignedBy), ...(await instituteAdminIds(exam.instituteId, t))];
    // Each evaluator hears about the sections they evaluate.
    const forEvaluator = new Map<string, string[]>();
    for (const a of done) {
      const evaluator = evaluators.find((e) => sectionKey(e.sectionId) === sectionKey(a.sectionId));
      if (evaluator) forEvaluator.set(evaluator.teacherId, [...(forEvaluator.get(evaluator.teacherId) ?? []), sectionOf(a)?.sectionName ?? ""]);
    }
    await notifyAll(
      [
        ...Array.from(new Set(adminIds)).map((userId) => ({
          instituteId: exam.instituteId,
          userId,
          type: "SCAN_COMPLETED",
          title: "Answer sheets uploaded",
          message: `Uploading for ${workLabel(exam, names)} is complete (${summary}).`,
          referenceId: exam.examId,
        })),
        ...[...forEvaluator].map(([userId, sectionNames]) => ({
          instituteId: exam.instituteId,
          userId,
          type: "SCAN_COMPLETED",
          title: "Sheets ready to evaluate",
          message: `All answer sheets of ${workLabel(exam, sectionNames)} are uploaded.`,
          referenceId: exam.examId,
        })),
      ],
      t
    );
  });
  // Sheets may all have their marks already (marked as they arrived): then that's 100% evaluated too.
  void checkExamEvaluated(exam.examId).catch(() => undefined);
  return { examId: exam.examId, scanStatus: SCAN_STATUS.COMPLETED, completedAt, counts: scanCountsFor(user, roster.counts) };
};

/**
 * Called by the upload paths before a sheet of this exam is added, replaced or deleted: only
 * the scanner given the sheet's section (or an admin) may, and not once that section's upload
 * is complete or results are out. Exams without any scanner keep the old behaviour (admins
 * only). `sectionId` is the sheet's section (null: no section); left out when it isn't known
 * yet, any open section of the scanner's will do.
 */
export const assertSheetWritable = async (user: any, examId: string | null | undefined, sectionId?: string | null) => {
  if (!examId) return;
  const exam = await Exam.findOne({ where: { examId, instituteId: user.instituteId, isDeleted: false }, attributes: ["examId", "status"] });
  if (!exam) return;
  // Students write the paper only after it is approved, so there is nothing to scan before.
  if (!(await isPaperApproved(exam))) {
    throw new ApiError(httpStatus.CONFLICT, "The question paper of this exam isn't approved yet, so answer sheets can't be uploaded.");
  }
  const scanners = await activeScanners(exam.examId);
  if (scanners.length && sectionId !== undefined) {
    const assignment = scanners.find((a) => sectionKey(a.sectionId) === sectionKey(sectionId));
    if (!assignment) {
      if (!isAdmin(user)) throw new ApiError(httpStatus.FORBIDDEN, "This section of the exam isn't assigned to you. Ask the admin to assign it to you under Exam Workflow.");
    } else {
      if (!isAdmin(user) && assignment.scannerId !== user.userId) {
        throw new ApiError(httpStatus.FORBIDDEN, "This section of the exam is assigned to another scanner.");
      }
      if (assignment.status === SCAN_STATUS.COMPLETED) {
        throw new ApiError(httpStatus.CONFLICT, "Uploading for this section is marked complete. Ask the admin to re-open it.");
      }
    }
  } else if (scanners.length) {
    const mine = scanners.filter((a) => a.scannerId === user.userId);
    if (!isAdmin(user) && !mine.length) throw new ApiError(httpStatus.FORBIDDEN, "This exam is assigned to another scanner.");
    if (!isAdmin(user) && mine.every((a) => a.status === SCAN_STATUS.COMPLETED)) {
      throw new ApiError(httpStatus.CONFLICT, "Uploading for this exam is marked complete. Ask the admin to re-open it.");
    }
  } else if (!isAdmin(user)) {
    throw new ApiError(httpStatus.FORBIDDEN, "This exam isn't assigned to you. Ask the admin to assign it to you under Exam Workflow.");
  }
  if (await publishedCount(exam.examId)) {
    throw new ApiError(httpStatus.CONFLICT, "Results of this exam are already published, so its sheets can't change.");
  }
};

/**
 * Called by the upload paths once a sheet of this exam was added, replaced or deleted. Marks the evaluators
 * of those sections (all of them when none are named) confirmed before then no longer cover the sheets: the
 * review is cleared (they evaluate the new scan and confirm again), and the exam's cross-check round is
 * cancelled, to start over after that.
 */
export const sheetsChangedAfterReview = async (examId: string | null | undefined, sections?: (string | null)[]) => {
  if (!examId) return;
  const keys = sections ? new Set(sections.map(sectionKey)) : null;
  const reviewed = (await activeEvaluators(examId)).filter((e) => e.reviewedAt && (!keys || keys.has(sectionKey(e.sectionId))));
  if (reviewed.length) {
    const exam: any = await Exam.findOne({ where: { examId }, include: EXAM_INCLUDES });
    const nameOf = exam ? new Map((await sectionsOfExam(exam)).map((s) => [sectionKey(s.sectionId), s.sectionName])) : new Map<string, string>();
    const byTeacher = new Map<string, string[]>();
    for (const e of reviewed) {
      await e.update({ reviewedAt: null, reviewedBy: null });
      byTeacher.set(e.teacherId, [...(byTeacher.get(e.teacherId) ?? []), nameOf.get(sectionKey(e.sectionId)) ?? ""]);
    }
    await notifyAll(
      [...byTeacher].map(([userId, names]) => ({
        instituteId: reviewed[0].instituteId,
        userId,
        type: "EVALUATION_REOPENED",
        title: "Answer sheets changed",
        message: `The answer sheets of ${exam ? workLabel(exam, names) : "an exam"} changed after you confirmed its marks. Evaluate the new sheets and mark it reviewed again.`,
        referenceId: examId,
      }))
    ).catch(() => undefined);
  }
  await closeRoundForReopen(examId, "sheets");
};

/** A sheet arriving for a student marked absent proves they sat the exam. */
export const clearAbsentFor = async (examId: string | null | undefined, studentId: string | null | undefined, userId: string) => {
  if (!examId || !studentId) return;
  await ExamAttendance.update(
    { status: ATTENDANCE_STATUS.PRESENT, markedBy: userId },
    { where: { examId, studentId, status: ATTENDANCE_STATUS.ABSENT } }
  ).catch(() => undefined);
};

// ═════════════════════════════════════════════════════════════════════════════
// EVALUATOR — the "100% evaluated" rule used when marking reviewed
// ═════════════════════════════════════════════════════════════════════════════

/** Throws unless these sections (all, when none are named) are fully uploaded and every sheet in them is evaluated. */
export const assertReadyForReview = async (instituteId: string, examId: string, sections?: (string | null)[]) => {
  const exam = await requireExam(instituteId, examId);
  const [roster, scanners] = await Promise.all([buildRoster(exam), activeScanners(exam.examId)]);
  const keys = sections ? new Set(sections.map(sectionKey)) : null;
  const targets = scanState(roster, scanners).sections.filter((s) => !keys || keys.has(sectionKey(s.sectionId)));
  if (!targets.length) throw new ApiError(httpStatus.CONFLICT, "There are no students or answer sheets to review yet.");
  for (const s of targets) {
    const where = sectionText(exam, s);
    const { counts } = s;
    if (!s.done) {
      throw new ApiError(
        httpStatus.CONFLICT,
        s.scanner
          ? `The scanner hasn't finished uploading ${where ? `the answer sheets of ${where}` : "this exam's answer sheets"} yet.`
          : `${where ? `In ${where}, ` : ""}${counts.pending} student${counts.pending === 1 ? " has" : "s have"} no answer sheet or absent mark yet.`
      );
    }
    if (counts.evaluated < counts.uploaded) {
      throw new ApiError(
        httpStatus.CONFLICT,
        `${where ? `In ${where}, ` : ""}${counts.uploaded - counts.evaluated} of ${counts.uploaded} answer sheets are not evaluated yet${
          counts.evaluationFailed ? ` (${counts.evaluationFailed} failed — re-run them)` : ""
        }. Evaluate every sheet before marking it reviewed.`
      );
    }
  }
  if (await publishedCount(exam.examId)) {
    throw new ApiError(httpStatus.CONFLICT, "Results of this exam are already published.");
  }
  return { exam, counts: countsOf(roster.rows.filter((r) => !keys || keys.has(sectionKey(r.sectionId)))) };
};

// ═════════════════════════════════════════════════════════════════════════════
// ADMIN — publish / unpublish results
// ═════════════════════════════════════════════════════════════════════════════

/** A student's result from their marks; the grade comes from the school's bands (Marks & grading). */
const resultFor = (marks: number | null, totalMarks: number, passingMarks: number, scale: GradeBand[]) => {
  if (marks == null) return { percentage: null, grade: null, resultStatus: RESULT_STATUS.NOT_EVALUATED };
  const bounded = Math.max(0, Math.min(Number(marks), totalMarks));
  const percentage = totalMarks > 0 ? round2((bounded / totalMarks) * 100) : 0;
  return {
    marksObtained: round2(bounded),
    percentage,
    grade: gradeOn(scale, percentage),
    resultStatus: bounded >= passingMarks ? RESULT_STATUS.PASS : RESULT_STATUS.FAIL,
  };
};

const publishResults = async (admin: any, examId: string) => {
  const instituteId = admin.instituteId;
  const exam = await requireExam(instituteId, examId);
  const [roster, scanners, evaluators] = await Promise.all([buildRoster(exam), activeScanners(exam.examId), activeEvaluators(exam.examId)]);
  // One result list for the class: every section evaluated and reviewed, every section uploaded.
  if (!evaluators.length) throw new ApiError(httpStatus.CONFLICT, "Assign an evaluator first.");
  const review = reviewState(roster, evaluators);
  const noEvaluator = review.sections.find((s) => !s.evaluator);
  if (noEvaluator) throw new ApiError(httpStatus.CONFLICT, `Assign an evaluator for ${sectionText(exam, noEvaluator) || "this exam"} first.`);
  const notReviewed = review.sections.find((s) => !s.evaluator?.reviewedAt);
  if (notReviewed) {
    throw new ApiError(httpStatus.CONFLICT, `The evaluator hasn't marked ${sectionText(exam, notReviewed) || "this exam"} as reviewed yet.`);
  }
  await assertCrossCheckDone(exam);

  const scan = scanState(roster, scanners);
  if (!scan.done) {
    const notScanned = scan.sections.find((s) => !s.done);
    throw new ApiError(httpStatus.CONFLICT, `Answer sheet upload isn't complete for ${(notScanned && sectionText(exam, notScanned)) || "this exam"}.`);
  }
  const students = roster.rows.filter((r) => r.studentId);
  const notEvaluated = students.filter((r) => r.state === "UPLOADED" && r.evaluationStatus !== "Success");
  if (notEvaluated.length) {
    throw new ApiError(httpStatus.CONFLICT, `${notEvaluated.length} uploaded sheet${notEvaluated.length === 1 ? " is" : "s are"} not evaluated.`);
  }
  if (!students.length) throw new ApiError(httpStatus.BAD_REQUEST, "No enrolled students to publish results for.");

  const publishedAt = new Date();
  const { gradingScale, recheckPolicy } = await settingsOf(instituteId);
  // Every result of the exam keeps the deadline it was published with (also when rechecks
  // aren't offered on it now, should the school offer them later).
  const claimsCloseAt = recheckClosesAt(publishedAt, recheckPolicy.days);
  const offered = recheckCovers(recheckPolicy, exam.examType, exam.subjectId);
  const summary = await sequelize.transaction(async (t) => {
    await Exam.findOne({ where: { examId: exam.examId }, transaction: t, lock: t.LOCK.UPDATE });
    if (await publishedCount(exam.examId, t)) {
      throw new ApiError(httpStatus.CONFLICT, "Results of this exam are already published.");
    }

    const rows = students.map((r) => {
      const base = {
        resultId: newId("result"),
        instituteId,
        examId: exam.examId,
        studentId: r.studentId as string,
        rollNo: r.rollNo,
        classId: exam.classId,
        // The student's own section (a whole-class exam has none of its own).
        sectionId: r.sectionId ?? exam.sectionId,
        sessionId: exam.sessionId,
        subjectId: exam.subjectId,
        examType: exam.examType,
        sheetId: r.sheetId,
        evaluationId: r.evaluationId,
        totalMarks: exam.totalMarks,
        passingMarks: exam.passingMarks,
        publishedAt,
        publishedBy: admin.userId,
        recheckClosesAt: claimsCloseAt,
      };
      if (r.state !== "UPLOADED") {
        return { ...base, marksObtained: null, percentage: null, grade: null, resultStatus: RESULT_STATUS.ABSENT };
      }
      return { ...base, ...resultFor(r.score, exam.totalMarks, exam.passingMarks, gradingScale) };
    });
    await StudentResult.bulkCreate(rows as any[], { transaction: t });
    await Exam.update({ status: "Completed" }, { where: { examId: exam.examId }, transaction: t });

    const label = examLabel(exam);
    await notifyAll(
      [
        ...rows.map((r: any) => ({
          instituteId,
          userId: r.studentId,
          type: "RESULT_PUBLISHED",
          title: "Result published",
          // The deadline only when the student can claim: rechecks offered, and a sheet to recheck.
          message:
            !offered || r.resultStatus === RESULT_STATUS.ABSENT || !r.evaluationId
              ? `Your result for ${label} is out.`
              : `Your result for ${label} is out. You can ask for a recheck until ${deadlineText(claimsCloseAt)}.`,
          referenceId: exam.examId,
        })),
        ...[...new Set([...evaluators.map((e) => e.teacherId), exam.teacherId])].map((userId) => ({
          instituteId,
          userId,
          type: "RESULT_PUBLISHED",
          title: "Results published",
          message: offered
            ? `Results of ${label} were published. Students can claim a recheck until ${deadlineText(claimsCloseAt)}.`
            : `Results of ${label} were published.`,
          referenceId: exam.examId,
        })),
      ],
      t
    );

    return {
      recheckOffered: offered,
      recheckClosesAt: offered ? claimsCloseAt : null,
      recheckWindowDays: recheckPolicy.days,
      published: rows.length,
      passed: rows.filter((r: any) => r.resultStatus === RESULT_STATUS.PASS).length,
      failed: rows.filter((r: any) => r.resultStatus === RESULT_STATUS.FAIL).length,
      absent: rows.filter((r: any) => r.resultStatus === RESULT_STATUS.ABSENT).length,
    };
  });

  // Students' homes show the new results (and their recheck deadlines) straight away.
  invalidate(`home:student:${instituteId}:`);
  return { examId: exam.examId, publishedAt, ...summary };
};

/** Withdraws published results (kept as soft-deleted rows). Not while a recheck is open. */
const unpublishResults = async (admin: any, examId: string) => {
  const instituteId = admin.instituteId;
  const exam = await requireExam(instituteId, examId);
  const openRechecks = await RecheckRequest.count({ where: { examId: exam.examId, status: { [Op.in]: RECHECK_OPEN_STATUSES } } });
  if (openRechecks) throw new ApiError(httpStatus.CONFLICT, `Resolve the ${openRechecks} open recheck request${openRechecks === 1 ? "" : "s"} first.`);

  const withdrawn = await sequelize.transaction(async (t) => {
    await Exam.findOne({ where: { examId: exam.examId }, transaction: t, lock: t.LOCK.UPDATE });
    const [count] = await StudentResult.update({ isDeleted: true }, { where: { examId: exam.examId, isDeleted: false }, transaction: t });
    if (!count) throw new ApiError(httpStatus.NOT_FOUND, "Results of this exam are not published.");
    await Exam.update({ status: "Approved" }, { where: { examId: exam.examId }, transaction: t });
    return count;
  });
  return { examId: exam.examId, withdrawn };
};

// ═════════════════════════════════════════════════════════════════════════════
// RESULTS — admin tables and the student's own results
// ═════════════════════════════════════════════════════════════════════════════

const toResultRow = (r: any, rank: number | null) => ({
  resultId: r.resultId,
  examId: r.examId,
  studentId: r.studentId,
  studentName: r.student?.userName ?? "",
  rollNo: r.rollNo,
  className: r.exam?.class?.className ?? "",
  // The student's own section (a whole-class exam has none of its own).
  sectionName: r.resultSection?.sectionName ?? r.exam?.section?.sectionName ?? "",
  subjectName: r.subject?.subjectName ?? r.exam?.subject?.subjectName ?? "",
  sessionName: r.exam?.session?.sessionName ?? "",
  examType: r.examType,
  marksObtained: r.marksObtained == null ? null : Number(r.marksObtained),
  totalMarks: r.totalMarks,
  passingMarks: r.passingMarks,
  percentage: r.percentage == null ? null : Number(r.percentage),
  grade: r.grade,
  resultStatus: r.resultStatus,
  rank,
  publishedAt: r.publishedAt,
  revisedAt: r.revisedAt,
  revisionCount: r.revisionCount,
});

/** Published results across the institute, filterable, paged, with summary stats. */
const listResults = async (admin: any, query: any) => {
  const instituteId = admin.instituteId;
  const { page, limit, offset } = paging(query, 20);
  const where: any = { instituteId, isDeleted: false };
  for (const key of ["examId", "classId", "sectionId", "subjectId", "sessionId", "examType"]) {
    if (clean(query?.[key])) where[key] = clean(query[key]);
  }
  const status = clean(query?.resultStatus).toUpperCase();
  if ((Object.values(RESULT_STATUS) as string[]).includes(status)) where.resultStatus = status;

  const search = clean(query?.search);
  const studentWhere = search
    ? { userName: { [Op.iLike]: `%${search.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` } }
    : undefined;
  const include: any[] = [
    { model: UserModal, as: "student", attributes: ["userId", "userName"], required: Boolean(studentWhere), where: studentWhere },
    { model: Subject, as: "subject", attributes: ["subjectName"], required: false },
    { model: Section, as: "resultSection", attributes: ["sectionName"], required: false },
    { model: Exam, as: "exam", attributes: ["examId"], required: false, include: EXAM_INCLUDES.filter((i) => i.as !== "teacher") },
  ];

  const [{ rows, count }, stats] = await Promise.all([
    StudentResult.findAndCountAll({
      where,
      include,
      order: [["percentage", "DESC NULLS LAST"], ["rollNo", "ASC"]],
      limit,
      offset,
      distinct: true,
    }),
    StudentResult.findAll({
      where,
      include: studentWhere ? [{ model: UserModal, as: "student", attributes: [], where: studentWhere }] : [],
      attributes: [
        [sequelize.fn("COUNT", sequelize.col("StudentResult.id")), "total"],
        [sequelize.literal(`COUNT(*) FILTER (WHERE "StudentResult"."resultStatus" = 'PASS')`), "passed"],
        [sequelize.literal(`COUNT(*) FILTER (WHERE "StudentResult"."resultStatus" = 'FAIL')`), "failed"],
        [sequelize.literal(`COUNT(*) FILTER (WHERE "StudentResult"."resultStatus" = 'ABSENT')`), "absent"],
        [sequelize.fn("AVG", sequelize.col("StudentResult.percentage")), "averagePercentage"],
        [sequelize.fn("MAX", sequelize.col("StudentResult.percentage")), "topPercentage"],
      ],
      raw: true,
    }) as unknown as Promise<any[]>,
  ]);

  const s = stats[0] ?? {};
  return {
    results: rows.map((r, i) => toResultRow(r, where.examId ? offset + i + 1 : null)),
    summary: {
      total: Number(s.total) || 0,
      passed: Number(s.passed) || 0,
      failed: Number(s.failed) || 0,
      absent: Number(s.absent) || 0,
      passRate: Number(s.total) - Number(s.absent) > 0 ? round2((Number(s.passed) / (Number(s.total) - Number(s.absent))) * 100) : 0,
      averagePercentage: s.averagePercentage == null ? null : round2(Number(s.averagePercentage)),
      topPercentage: s.topPercentage == null ? null : round2(Number(s.topPercentage)),
    },
    pagination: pageInfo(count, page, limit),
  };
};

/**
 * Most results one answer carries: years of a student's subjects and exams. Past it, the oldest
 * exams are left out whole (never some of an exam's subjects), and `truncated` says so.
 */
const MY_RESULTS_CAP = 600;

/** A student's own published results, grouped by session and exam type (Mid-Term, Final…). */
const myResults = async (student: any, query: any) => {
  const where: any = { studentId: student.userId, instituteId: student.instituteId, isDeleted: false };
  if (clean(query?.examType)) where.examType = clean(query.examType);
  if (clean(query?.sessionId)) where.sessionId = clean(query.sessionId);

  const [rows, activeSession]: [any[], any] = await Promise.all([
    StudentResult.findAll({
      where,
      include: [
        { model: Subject, as: "subject", attributes: ["subjectName"], required: false },
        { model: Section, as: "resultSection", attributes: ["sectionName"], required: false },
        { model: Exam, as: "exam", attributes: ["examId", "examDate"], required: false, include: EXAM_INCLUDES.filter((i) => i.as !== "teacher") },
      ],
      order: [["publishedAt", "DESC"], ["id", "DESC"]],
      limit: MY_RESULTS_CAP + 1,
    }),
    Session.findOne({
      where: { instituteId: student.instituteId, isActive: true },
      attributes: ["sessionId", "sessionName"],
    }),
  ]);
  // More than the cap: keep whole exams (session + exam type), newest first.
  const truncated = rows.length > MY_RESULTS_CAP;
  if (truncated) {
    const lastKept = rows[MY_RESULTS_CAP - 1];
    const cut = `${lastKept.sessionId}|${lastKept.examType}`;
    const keep = new Set(rows.slice(0, MY_RESULTS_CAP).map((r) => `${r.sessionId}|${r.examType}`));
    // The exam at the edge may have more subjects past it: drop it unless it is the only one kept.
    if (keep.size > 1) keep.delete(cut);
    rows.splice(0, rows.length, ...rows.filter((r) => keep.has(`${r.sessionId}|${r.examType}`)));
  }

  const examIds = Array.from(new Set(rows.map((r) => r.examId)));
  const [rechecks, averages, template, settings] = await Promise.all([
    examIds.length
      ? RecheckRequest.findAll({
          where: { studentId: student.userId, examId: { [Op.in]: examIds } },
          attributes: ["requestId", "examId", "status", "category", "createdAt", "completedAt"],
        })
      : Promise.resolve([] as RecheckRequest[]),
    classAverages(examIds),
    resultTemplateOf(student.instituteId),
    settingsOf(student.instituteId),
  ]);
  const recheckByExam = new Map(rechecks.map((r) => [r.examId, r]));
  const { gradingScale, recheckPolicy } = settings;
  const now = Date.now();

  const groups = new Map<string, any>();
  for (const r of rows) {
    const sessionName = r.exam?.session?.sessionName ?? "";
    const isCurrentSession = Boolean(
      (activeSession?.sessionId && r.sessionId === activeSession.sessionId) ||
      r.exam?.session?.isActive === true
    );
    const key = `${r.sessionId}|${r.examType}`;
    if (!groups.has(key)) {
      groups.set(key, {
        sessionId: r.sessionId,
        sessionName,
        isCurrentSession,
        examType: r.examType,
        subjects: [] as any[],
      });
    }
    const recheck = recheckByExam.get(r.examId);
    const window = windowView(r, recheckPolicy.days, now);
    const blocked = recheckBlockedReason(r, recheck, window, recheckPolicy);
    groups.get(key).subjects.push({
      ...toResultRow(r, null),
      examDate: r.exam?.examDate ?? null,
      evaluationId: r.evaluationId,
      /** The average percentage of everyone who sat the exam (absentees not counted). */
      classAverage: averages.get(r.examId) ?? null,
      recheck: recheck
        ? {
            requestId: recheck.requestId,
            status: recheck.status,
            category: recheck.category,
            categoryLabel: recheckCategoryLabel(recheck.category),
            requestedAt: recheck.createdAt,
            completedAt: recheck.completedAt,
          }
        : null,
      canRequestRecheck: !blocked,
      recheckBlockedReason: blocked,
      /** Whether the school's recheck policy offers rechecks on this exam now (claims on, its exam type and subject chosen). */
      recheckOffered: recheckCovers(recheckPolicy, r.examType, r.subjectId),
      /** Until when this result can be claimed (closesAt), whether it still can, and the window's length in days. */
      recheckWindow: window,
    });
  }

  const summarise = (subjects: any[]) => {
    const sat = subjects.filter((s) => s.resultStatus !== RESULT_STATUS.ABSENT);
    const obtained = sat.reduce((sum, s) => sum + (s.marksObtained ?? 0), 0);
    const total = sat.reduce((sum, s) => sum + (s.totalMarks ?? 0), 0);
    const percentage = total > 0 ? round2((obtained / total) * 100) : null;
    return {
      subjects: subjects.length,
      obtained: round2(obtained),
      total,
      percentage,
      grade: gradeOn(gradingScale, percentage),
      passed: sat.every((s) => s.resultStatus === RESULT_STATUS.PASS) && sat.length > 0,
    };
  };

  return {
    activeSession: activeSession ? { sessionId: activeSession.sessionId, sessionName: activeSession.sessionName } : null,
    groups: [...groups.values()].map((g) => ({ ...g, summary: summarise(g.subjects) })),
    /** What the school lets students see of a result besides its marks (Results → Template). */
    studentView: template.studentView,
    categories: RECHECK_CATEGORIES,
    /** The school's recheck policy now: whether claims are taken, on which exams, and for how many days after publishing. */
    recheckPolicy: policyForStudent(recheckPolicy),
    /** Older exams were left out (more than MY_RESULTS_CAP results); ?sessionId reads one session. */
    truncated,
  };
};

/** Each exam's class average: the mean percentage of the students who sat it. */
const classAverages = async (examIds: string[]) => {
  if (!examIds.length) return new Map<string, number>();
  const rows = (await StudentResult.findAll({
    where: { examId: { [Op.in]: examIds }, isDeleted: false, resultStatus: { [Op.in]: [RESULT_STATUS.PASS, RESULT_STATUS.FAIL] } },
    attributes: ["examId", [sequelize.fn("AVG", sequelize.col("percentage")), "average"]],
    group: ["examId"],
    raw: true,
  })) as unknown as { examId: string; average: string | number | null }[];
  return new Map(rows.filter((r) => r.average != null).map((r) => [r.examId, round2(Number(r.average))]));
};

/**
 * Why this result can't be rechecked (null: it can). One claim per exam, on an evaluated
 * sheet, while the school's recheck policy offers rechecks on it (claims on, its exam type and
 * subject chosen), before its recheck window closes.
 */
const recheckBlockedReason = (result: any, existing: any, window: ReturnType<typeof windowView>, policy: RecheckPolicyRule) => {
  if (existing) return "You have already made a claim for this exam. Only one is allowed.";
  if (result.resultStatus === RESULT_STATUS.ABSENT) return "You were absent, so there is no answer sheet to recheck.";
  if (!result.evaluationId) return "There is no evaluated answer sheet for this result.";
  if (!policy.enabled) return "Your school isn't accepting recheck claims at the moment.";
  if (!recheckCovers(policy, result.examType, result.subjectId)) return "Your school doesn't offer rechecks on this exam.";
  if (!window.open) {
    return `The recheck window closed on ${deadlineText(new Date(window.closesAt))}. Claims are accepted for ${window.days} day${window.days === 1 ? "" : "s"} after a result is published.`;
  }
  return null;
};

/** The recheck policy as students' pages need it: on or off, the days, which exams (subjects only as "some"). */
const policyForStudent = (p: RecheckPolicyRule) => ({ enabled: p.enabled, days: p.days, examTypes: p.examTypes, subjectsLimited: p.subjectIds != null });

/** A claim as its student sees it: what was asked, where it is, and the decision (the evaluator stays anonymous). */
const claimForStudent = (request: any, assignment: any, result: any) => {
  const decided = request.status === "Completed" || request.status === "Rejected";
  const previous = assignment?.previousScore == null ? null : Number(assignment.previousScore);
  const revised = assignment?.revisedScore == null ? null : Number(assignment.revisedScore);
  const changed = request.status === "Completed" && revised != null && (previous == null || Math.abs(previous - revised) >= 0.005);
  return {
    requestId: request.requestId,
    examId: request.examId,
    category: request.category,
    categoryLabel: recheckCategoryLabel(request.category),
    questions: (request.questions ?? []) as ClaimedQuestion[],
    reason: request.reason,
    status: request.status,
    requestedAt: request.createdAt,
    /** The admin sent it to an evaluator. */
    assignedAt: assignment?.assignedAt ?? null,
    /** The evaluator rechecked it (their marks stay hidden until the admin approves them). */
    recheckedAt: request.status === "Awaiting Approval" || request.status === "Completed" ? (assignment?.completedAt ?? null) : null,
    completedAt: request.completedAt,
    decision: decided
      ? {
          outcome: request.status === "Rejected" ? "REJECTED" : changed ? "CHANGED" : "UNCHANGED",
          previousScore: previous,
          revisedScore: request.status === "Rejected" ? null : revised,
          note: request.decisionNote ?? (request.status === "Rejected" ? null : (assignment?.teacherNote ?? null)),
          decidedAt: request.completedAt,
        }
      : null,
    result: result
      ? {
          resultId: result.resultId,
          marksObtained: result.marksObtained == null ? null : Number(result.marksObtained),
          totalMarks: result.totalMarks,
          percentage: result.percentage == null ? null : Number(result.percentage),
          grade: result.grade,
          resultStatus: result.resultStatus,
          revisedAt: result.revisedAt,
          revisionCount: result.revisionCount,
        }
      : null,
  };
};

/**
 * One of my published results in full: its marks, the class average, each question's marks
 * and the evaluation's feedback (as far as the school lets students see them), and my claim.
 */
const myResultDetail = async (student: any, resultId: string) => {
  const r: any = await StudentResult.findOne({
    where: { resultId: clean(resultId), studentId: student.userId, instituteId: student.instituteId, isDeleted: false },
    include: [
      { model: Subject, as: "subject", attributes: ["subjectName"], required: false },
      { model: Section, as: "resultSection", attributes: ["sectionName"], required: false },
      { model: Exam, as: "exam", attributes: ["examId", "examDate"], required: false, include: EXAM_INCLUDES.filter((i) => i.as !== "teacher") },
    ],
  });
  if (!r) throw new ApiError(httpStatus.NOT_FOUND, "Result not found.");

  // The result names its evaluation (the evaluation's own studentId isn't always the student's).
  const [template, evaluation, request, averages, settings] = await Promise.all([
    resultTemplateOf(student.instituteId),
    r.evaluationId ? AIEvaluation.findOne({ where: { evaluationId: r.evaluationId }, attributes: ["evaluations", "feedback", "studentAnsOcr", "standardAnsOcr"] }) : null,
    RecheckRequest.findOne({ where: { studentId: student.userId, examId: r.examId } }),
    classAverages([r.examId]),
    settingsOf(student.instituteId),
  ]);
  const assignment = request ? await RecheckAssignment.findOne({ where: { requestId: request.requestId } }) : null;
  const view = template.studentView;
  const questions = view.questionMarks && evaluation
    ? questionsOf(evaluation.evaluations, { student: evaluation.studentAnsOcr, answerKey: evaluation.standardAnsOcr })
    : null;
  const policy = settings.recheckPolicy;
  const window = windowView(r, policy.days);
  const blocked = recheckBlockedReason(r, request, window, policy);

  return {
    result: {
      ...toResultRow(r, null),
      examDate: r.exam?.examDate ?? null,
      evaluationId: r.evaluationId,
      sessionId: r.sessionId,
      classAverage: averages.get(r.examId) ?? null,
    },
    studentView: view,
    /** null: the school doesn't show question marks to students; []: none recorded. */
    questions: questions
      ? questions.map((q) => (view.feedback ? q : { ...q, feedback: null, strengths: [], improvements: [] }))
      : null,
    /** The questions' marks added up (compare with the total). */
    questionTotal: questions?.length ? round2(questions.reduce((s, q) => s + (q.obtained ?? 0), 0)) : null,
    feedback: view.feedback ? clean(evaluation?.feedback) || null : null,
    claim: request ? claimForStudent(request, assignment, r) : null,
    canRequestRecheck: !blocked,
    recheckBlockedReason: blocked,
    recheckOffered: recheckCovers(policy, r.examType, r.subjectId),
    recheckWindow: window,
    recheckPolicy: policyForStudent(policy),
    categories: RECHECK_CATEGORIES,
  };
};

/**
 * The school's recheck policy as the student's pages need it, and whether I have made any claim
 * (the sidebar drops Recheck Claims when claims are off and I have none).
 */
const myRecheckPolicy = async (student: any) => {
  const [settings, claims] = await Promise.all([
    settingsOf(student.instituteId),
    RecheckRequest.count({ where: { studentId: student.userId, instituteId: student.instituteId } }),
  ]);
  return { ...policyForStudent(settings.recheckPolicy), claims };
};

/** Most claims one answer carries (newest first); `truncated` says older ones were left out. */
const MY_CLAIMS_CAP = 500;

/** Every claim I have made, newest first, with where each one is and its decision. */
const myClaims = async (student: any) => {
  const requests = await RecheckRequest.findAll({
    where: { studentId: student.userId, instituteId: student.instituteId },
    order: [["createdAt", "DESC"], ["id", "DESC"]],
    limit: MY_CLAIMS_CAP + 1,
  });
  const truncated = requests.length > MY_CLAIMS_CAP;
  if (truncated) requests.length = MY_CLAIMS_CAP;
  if (!requests.length) return { claims: [], categories: RECHECK_CATEGORIES, truncated };
  const examIds = Array.from(new Set(requests.map((r) => r.examId)));
  const [exams, assignments, results] = await Promise.all([
    Exam.findAll({ where: { examId: { [Op.in]: examIds } }, include: EXAM_INCLUDES.filter((i) => i.as !== "teacher") }),
    RecheckAssignment.findAll({ where: { requestId: { [Op.in]: requests.map((r) => r.requestId) } } }),
    StudentResult.findAll({ where: { studentId: student.userId, examId: { [Op.in]: examIds }, isDeleted: false } }),
  ]);
  const examById = new Map(exams.map((e: any) => [e.examId, e]));
  const assignmentOf = new Map(assignments.map((a) => [a.requestId, a]));
  const resultOf = new Map(results.map((r) => [r.examId, r]));
  return {
    claims: requests.map((req) => {
      const exam: any = examById.get(req.examId);
      return {
        ...claimForStudent(req, assignmentOf.get(req.requestId), resultOf.get(req.examId)),
        label: exam ? examLabel(exam) : req.examId,
        subjectName: exam?.subject?.subjectName ?? "",
        examType: exam?.examType ?? "",
        examDate: exam?.examDate ?? null,
        sessionId: exam?.sessionId ?? null,
        sessionName: exam?.session?.sessionName ?? "",
      };
    }),
    categories: RECHECK_CATEGORIES,
    truncated,
  };
};

/**
 * My report card for one exam of a session, as the school prints it: the class sheet of my
 * class reduced to my own row (the class averages and how many are ranked stay), with the
 * school's template, header lines and grade bands.
 */
const myReportCard = async (student: any, query: any) => {
  const instituteId = student.instituteId;
  const sessionId = clean(query?.sessionId);
  const examType = clean(query?.examType);
  if (!sessionId || !examType) throw new ApiError(httpStatus.BAD_REQUEST, "Choose the session and the exam.");
  // The class I sat this exam in: from my published results of it.
  const mine = await StudentResult.findOne({ where: { studentId: student.userId, instituteId, sessionId, examType, isDeleted: false }, attributes: ["classId"] });
  if (!mine?.classId) throw new ApiError(httpStatus.NOT_FOUND, "No results of this exam are published for you yet.");
  const sheet: any = await ClassResultsService.classResults({ instituteId }, { classId: mine.classId, sessionId, examType });
  const me = sheet.students.find((s: any) => s.studentId === student.userId);
  if (!me) throw new ApiError(httpStatus.NOT_FOUND, "No results of this exam are published for you yet.");
  const bits = await printBitsOf(instituteId);
  return {
    sheet: { ...sheet, students: [me], summary: { ...sheet.summary, topper: null } },
    rankedCount: sheet.students.filter((s: any) => s.rank != null).length,
    ...bits,
  };
};

// ═════════════════════════════════════════════════════════════════════════════
// RECHECK — one per student per exam
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Student claims a recheck of a published result: the kind of concern (category), the
 * questions it is about (none: the whole paper) and their reason. One claim per exam, ever,
 * and only until the result's recheck window closes.
 */
const createRecheck = async (student: any, body: any) => {
  const instituteId = student.instituteId;
  const reason = clean(body?.reason).slice(0, 1000) || null;
  // The older form (POST /recheck-requests/create) sends no category.
  const category = (clean(body?.category).toUpperCase() || "OTHER") as RecheckCategory;
  if (!RECHECK_CATEGORIES.some((c) => c.key === category)) throw new ApiError(httpStatus.BAD_REQUEST, "Choose what kind of marking concern this is.");
  let examId = clean(body?.examId);
  const evaluationId = clean(body?.evaluationId);

  if (!examId && evaluationId) {
    const ev = await AIEvaluation.findOne({ where: { evaluationId, studentId: student.userId }, attributes: ["examId"] });
    examId = ev?.examId ?? "";
  }
  if (!examId) throw new ApiError(httpStatus.BAD_REQUEST, "Choose the result you want rechecked.");

  const result = await StudentResult.findOne({ where: { examId, studentId: student.userId, instituteId, isDeleted: false } });
  if (!result) throw new ApiError(httpStatus.NOT_FOUND, "There is no published result for this exam.");
  if (result.resultStatus === RESULT_STATUS.ABSENT || !result.evaluationId) {
    throw new ApiError(httpStatus.BAD_REQUEST, "A recheck needs an evaluated answer sheet.");
  }
  // The school's recheck policy decides, whatever the page still shows: claims on, this exam
  // offered, and its window still open.
  const policy = (await settingsOf(instituteId)).recheckPolicy;
  if (!policy.enabled) throw new ApiError(httpStatus.FORBIDDEN, "Your school isn't accepting recheck claims at the moment.");
  if (!recheckCovers(policy, result.examType, result.subjectId)) throw new ApiError(httpStatus.FORBIDDEN, "Your school doesn't offer rechecks on this exam.");
  const window = windowView(result, policy.days);
  if (!window.open) {
    throw new ApiError(
      httpStatus.FORBIDDEN,
      `The recheck window for this result closed on ${deadlineText(new Date(window.closesAt))}. Claims are accepted for ${window.days} day${window.days === 1 ? "" : "s"} after a result is published.`
    );
  }

  // The questions named must be on the evaluated paper; their marks are kept as they were.
  const asked: string[] = Array.isArray(body?.questions) ? Array.from(new Set(body.questions.map((q: unknown) => clean(q)).filter(Boolean))) : [];
  let questions: ClaimedQuestion[] | null = null;
  if (asked.length) {
    // The student's own published result names the evaluation.
    const ev = await AIEvaluation.findOne({ where: { evaluationId: result.evaluationId as string }, attributes: ["evaluations"] });
    const paper = questionsOf(ev?.evaluations);
    const unknown = asked.filter((k) => !paper.some((q) => q.key === k));
    if (unknown.length) throw new ApiError(httpStatus.BAD_REQUEST, `${unknown.join(", ")} ${unknown.length === 1 ? "isn't" : "aren't"} on your evaluated paper.`);
    questions = paper.filter((q) => asked.includes(q.key)).map((q) => ({ questionId: q.key, label: q.label, obtained: q.obtained, maximum: q.maximum }));
  }

  const exam = await requireExam(instituteId, examId);
  const created = await sequelize.transaction(async (t) => {
    // Serialise per student+exam so a double click can't create two requests.
    await StudentResult.findOne({ where: { id: result.id }, transaction: t, lock: t.LOCK.UPDATE });
    const existing = await RecheckRequest.findOne({ where: { studentId: student.userId, examId }, transaction: t });
    if (existing) throw new ApiError(httpStatus.CONFLICT, "You have already requested a recheck for this exam. Only one recheck is allowed.");

    const request = await RecheckRequest.create(
      {
        requestId: newId("recheck"),
        studentId: student.userId,
        instituteId,
        examId,
        evaluationId: result.evaluationId as string,
        subjectId: result.subjectId,
        category,
        questions,
        reason,
        status: "Pending",
      },
      { transaction: t }
    );
    const adminIds = await instituteAdminIds(instituteId, t);
    const about = questions?.length ? ` (${questions.map((q) => q.label).join(", ")})` : "";
    await notifyAll(
      adminIds.map((userId) => ({
        instituteId,
        userId,
        type: "RECHECK_REQUESTED",
        title: "Recheck requested",
        message: `${student.userName ?? "A student"} asked for a recheck of ${examLabel(exam)}: ${recheckCategoryLabel(category)}${about}.`,
        referenceId: request.requestId,
      })),
      t
    );
    return request;
  });
  // The student's home stops offering this result for a claim; the admin's lists the new request.
  invalidate(`home:student:${instituteId}:${student.userId}:`);
  invalidate(`home:admin:${instituteId}`);
  return { requestId: created.requestId, status: created.status, examId, category, questions, requestedAt: created.createdAt, recheckClosesAt: window.closesAt };
};

/**
 * The questions a claim names, as they stand on the paper now: the text, the marks when the
 * claim was made and now, and the evaluation's feedback (empty for a whole-paper claim).
 */
const claimedDetail = (claimed: ClaimedQuestion[] | null | undefined, paper: PaperQuestion[]) =>
  (claimed ?? []).map((c) => {
    const q = paper.find((p) => p.key === c.questionId);
    return {
      questionId: c.questionId,
      label: c.label,
      text: q?.text ?? "",
      obtainedAtClaim: c.obtained,
      obtained: q?.obtained ?? null,
      maximum: q?.maximum ?? c.maximum,
      feedback: q?.feedback ?? null,
    };
  });

const recheckRow = (
  r: any,
  exam: any,
  assignment: any,
  names: Map<string, string>,
  masked = false,
  paper: PaperQuestion[] = [],
  sheetId: string | null = null,
  /** The published evaluation's question-wise marks (what a draft is compared with). */
  paperEvaluations: unknown = []
) => {
  const studentName = names.get(r.studentId) ?? "";
  return {
    requestId: r.requestId,
    examId: r.examId,
    /** The answer sheet the claim is about (its marks history). */
    sheetId,
    label: exam ? examLabel(exam) : r.examId,
    examType: exam?.examType ?? "",
    subjectName: exam?.subject?.subjectName ?? "",
    className: exam?.class?.className ?? "",
    sectionName: exam?.section?.sectionName ?? "",
    sessionName: exam?.session?.sessionName ?? "",
    totalMarks: exam?.totalMarks == null ? null : Number(exam.totalMarks),
    studentId: masked ? null : r.studentId,
    studentName: masked ? maskName(studentName) : studentName,
    // The student's claim: the kind of concern, the questions it names, their words.
    category: r.category ?? null,
    categoryLabel: recheckCategoryLabel(r.category),
    questions: claimedDetail(r.questions, paper),
    questionCount: paper.length,
    reason: r.reason,
    decisionNote: r.decisionNote ?? null,
    status: r.status,
    requestedAt: r.createdAt,
    completedAt: r.completedAt,
    assignment: assignment
      ? {
          teacherId: assignment.teacherId,
          teacherName: names.get(assignment.teacherId) ?? "",
          assignedAt: assignment.assignedAt,
          previousScore: assignment.previousScore == null ? null : Number(assignment.previousScore),
          /** The teacher's marks: proposed while awaiting approval, final once approved. */
          revisedScore: assignment.revisedScore == null ? null : Number(assignment.revisedScore),
          teacherNote: assignment.teacherNote,
          /** When the teacher sent their decision. */
          completedAt: assignment.completedAt,
          approvedAt: assignment.approvedAt ?? null,
          approvedByName: assignment.approvedBy ? (names.get(assignment.approvedBy) ?? "") : null,
          /** The admin's note when they last sent the decision back. */
          returnNote: assignment.returnNote ?? null,
          returnedAt: assignment.returnedAt ?? null,
          /** What the decision changes (or changed), question by question. */
          changes: assignment.changes ?? [],
          /** The teacher's re-evaluation on the evaluation screen, before they decide. */
          draft: assignment.draft
            ? {
                totalScore: assignment.draft.totalScore ?? null,
                status: assignment.draft.status,
                aiRunAt: assignment.draft.aiRunAt ?? null,
                editedAt: assignment.draft.editedAt ?? null,
                changes: questionChanges(paperEvaluations, assignment.draft.evaluations),
              }
            : null,
        }
      : null,
  };
};

const decorateRechecks = async (requests: any[], masked = false) => {
  if (!requests.length) return [];
  const examIds = Array.from(new Set(requests.map((r) => r.examId)));
  const [exams, assignments, evaluations] = await Promise.all([
    Exam.findAll({ where: { examId: { [Op.in]: examIds } }, include: EXAM_INCLUDES }),
    RecheckAssignment.findAll({ where: { requestId: { [Op.in]: requests.map((r) => r.requestId) } } }),
    // The papers the claims are about, for the questions they name.
    AIEvaluation.findAll({ where: { evaluationId: { [Op.in]: requests.map((r) => r.evaluationId).filter(Boolean) } }, attributes: ["evaluationId", "sheetId", "evaluations"] }),
  ]);
  const examById = new Map(exams.map((e: any) => [e.examId, e]));
  const assignmentByRequest = new Map(assignments.map((a) => [a.requestId, a]));
  const evaluationOf = new Map(evaluations.map((e) => [e.evaluationId, e]));
  const userIds = Array.from(new Set([...requests.map((r) => r.studentId), ...assignments.flatMap((a) => [a.teacherId, a.approvedBy].filter(Boolean) as string[])]));
  const names = new Map((await UserModal.findAll({ where: { userId: { [Op.in]: userIds } }, attributes: ["userId", "userName"] })).map((u) => [u.userId, u.userName]));
  return requests.map((r) => {
    const ev = evaluationOf.get(r.evaluationId);
    return recheckRow(r, examById.get(r.examId), assignmentByRequest.get(r.requestId), names, masked, ev ? questionsOf(ev.evaluations) : [], ev?.sheetId ?? null, ev?.evaluations ?? []);
  });
};

/**
 * Requests about the exams of one session (and exam, e.g. Mid Term), as a where clause on examId;
 * {} when no session is asked for.
 */
const examsInScope = (instituteId: string, query: any) => {
  const sessionId = clean(query?.sessionId);
  if (!sessionId) return {};
  const examType = clean(query?.examType);
  return {
    examId: {
      [Op.in]: sequelize.literal(
        `(SELECT "examId" FROM viaexam_exams WHERE "instituteId" = ${sequelize.escape(instituteId)} AND "sessionId" = ${sequelize.escape(sessionId)}${
          examType ? ` AND "examType" = ${sequelize.escape(examType)}` : ""
        } AND "isDeleted" = false)`
      ),
    },
  };
};

/** Admin: recheck requests of the institute (?sessionId&examType scope the list and its counts). */
const listRechecks = async (admin: any, query: any) => {
  const { page, limit, offset } = paging(query, 10);
  const scope: any = { instituteId: admin.instituteId, ...examsInScope(admin.instituteId, query) };
  if (clean(query?.examId)) scope.examId = clean(query.examId);
  const where: any = { ...scope };
  if (clean(query?.status)) where.status = clean(query.status);
  const [{ rows, count }, byStatus] = await Promise.all([
    RecheckRequest.findAndCountAll({ where, order: [["createdAt", "DESC"], ["id", "DESC"]], limit, offset }),
    RecheckRequest.findAll({ where: scope, attributes: ["status", [sequelize.fn("COUNT", sequelize.col("id")), "n"]], group: ["status"], raw: true }) as unknown as Promise<
      { status: string; n: string }[]
    >,
  ]);
  const n = (status: string) => Number(byStatus.find((x) => x.status === status)?.n ?? 0);
  const summary = { pending: n("Pending"), underReview: n("Under Review"), awaitingApproval: n("Awaiting Approval"), completed: n("Completed"), rejected: n("Rejected") };
  return { requests: await decorateRechecks(rows), summary, pagination: { ...pageInfo(count, page, limit), hasMore: page * limit < count } };
};

/** Decided requests a list shows (newest first); open ones are always all there. */
const DECIDED_SHOWN = 200;

/** Admin hands a recheck to the exam's evaluator (default) or another eligible teacher. */
const assignRecheck = async (admin: any, requestId: string, body: any) => {
  const instituteId = admin.instituteId;
  const request = await RecheckRequest.findOne({ where: { requestId: clean(requestId), instituteId } });
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, "Recheck request not found.");
  if (!["Pending", "Under Review"].includes(request.status)) {
    throw new ApiError(httpStatus.CONFLICT, `This request is already ${request.status.toLowerCase()}.`);
  }
  const exam = await requireExam(instituteId, request.examId);
  // By default the recheck goes to whoever evaluated the student's section.
  const [evaluators, result] = await Promise.all([
    activeEvaluators(exam.examId),
    StudentResult.findOne({ where: { examId: exam.examId, studentId: request.studentId, isDeleted: false }, attributes: ["sectionId"] }),
  ]);
  const evaluator = evaluators.find((e) => sectionKey(e.sectionId) === sectionKey(result?.sectionId)) ?? evaluators[0] ?? null;
  const teacherId = clean(body?.teacherId) || evaluator?.teacherId || "";
  if (!teacherId) throw new ApiError(httpStatus.BAD_REQUEST, "Choose a teacher to recheck this answer sheet.");

  const teacherRole = await Role.findOne({ where: { role: "TEACHER" }, attributes: ["id"] });
  const teacher = await UserModal.findOne({
    where: { userId: teacherId, instituteId, roleId: teacherRole?.id ?? -1, status: 1, isDeleted: false },
    attributes: ["userId", "userName"],
  });
  if (!teacher) throw new ApiError(httpStatus.BAD_REQUEST, "That teacher is not active in your institute.");
  // Someone who knows the subject: the exam's evaluator, its subject teacher this session, or a teacher of it.
  const subjectName = exam.subject?.subjectName ?? "";
  const knowsSubject =
    evaluators.some((e) => e.teacherId === teacher.userId) ||
    teacher.userId === (await subjectTeacherIn(exam.sessionId, exam.subjectId)) ||
    specialisesIn((await TeacherProfile.findOne({ where: { userId: teacher.userId, instituteId }, attributes: ["specialization"] }))?.specialization, subjectName) ||
    (await Subject.count({ where: { instituteId, teacherId: teacher.userId, isDeleted: false, subjectName: { [Op.iLike]: subjectName.replace(/[\\%_]/g, (ch: string) => `\\${ch}`) } } })) > 0;
  if (!knowsSubject) {
    throw new ApiError(httpStatus.BAD_REQUEST, `${teacher.userName} doesn't teach ${subjectName}. Choose the exam's evaluator or another ${subjectName} teacher.`);
  }
  const evaluation = await AIEvaluation.findOne({ where: { evaluationId: request.evaluationId }, attributes: ["totalScore"] });

  const previousTeacher = await sequelize.transaction(async (t) => {
    const locked = await RecheckRequest.findOne({ where: { id: request.id }, transaction: t, lock: t.LOCK.UPDATE });
    if (!locked || !["Pending", "Under Review"].includes(locked.status)) throw new ApiError(httpStatus.CONFLICT, "This request was just updated. Reload and try again.");
    const existing = await RecheckAssignment.findOne({ where: { requestId: request.requestId }, transaction: t });
    const before = existing?.teacherId ?? null;
    if (existing) {
      // Another teacher starts afresh (no earlier send-back note or half decision).
      const fresh = before !== teacherId ? { revisedScore: null, teacherNote: null, completedAt: null, returnNote: null, returnedAt: null, draft: null, changes: null } : {};
      await existing.update({ teacherId, assignedBy: admin.userId, assignedAt: new Date(), ...fresh }, { transaction: t });
    } else {
      await RecheckAssignment.create(
        {
          requestId: request.requestId,
          instituteId,
          examId: exam.examId,
          teacherId,
          assignedBy: admin.userId,
          assignedAt: new Date(),
          previousScore: evaluation?.totalScore ?? null,
        },
        { transaction: t }
      );
    }
    await locked.update({ status: "Under Review", reviewedAt: new Date() }, { transaction: t });
    const label = examLabel(exam);
    const concern = [recheckCategoryLabel(request.category), (request.questions ?? []).map((q) => q.label).join(", ")].filter(Boolean).join(" · ");
    await notifyAll(
      [
        {
          instituteId,
          userId: teacherId,
          type: "RECHECK_ASSIGNED",
          title: "Recheck assigned",
          // The student's claim comes with it, so the teacher knows what to look at.
          message: `Re-evaluate one answer sheet of ${label}. The student's identity is hidden.${concern ? ` Concern: ${concern}.` : ""}${
            request.reason ? ` They wrote: “${preview(request.reason, 200)}”` : ""
          }`,
          referenceId: request.requestId,
        },
        { instituteId, userId: request.studentId, type: "RECHECK_UNDER_REVIEW", title: "Recheck under review", message: `Your recheck for ${label} is being reviewed.`, referenceId: request.requestId },
        ...(before && before !== teacherId
          ? [{ instituteId, userId: before, type: "RECHECK_UNASSIGNED", title: "Recheck reassigned", message: `A recheck of ${label} was given to another teacher.`, referenceId: request.requestId }]
          : []),
      ],
      t
    );
    return before;
  });
  return { requestId: request.requestId, teacherId, teacherName: teacher.userName, reassignedFrom: previousTeacher !== teacherId ? previousTeacher : null };
};

/** Admin turns a recheck down. */
const rejectRecheck = async (admin: any, requestId: string, body: any) => {
  const instituteId = admin.instituteId;
  const note = clean(body?.note).slice(0, 1000);
  if (!note) throw new ApiError(httpStatus.BAD_REQUEST, "Say why the recheck is rejected.");
  const request = await RecheckRequest.findOne({ where: { requestId: clean(requestId), instituteId } });
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, "Recheck request not found.");
  const exam = await requireExam(instituteId, request.examId);

  await sequelize.transaction(async (t) => {
    const locked = await RecheckRequest.findOne({ where: { id: request.id }, transaction: t, lock: t.LOCK.UPDATE });
    if (!locked || !["Pending", "Under Review"].includes(locked.status)) throw new ApiError(httpStatus.CONFLICT, `This request is already ${locked?.status?.toLowerCase() ?? "closed"}.`);
    // The reason stays on the claim, where the student reads the decision.
    await locked.update({ status: "Rejected", decisionNote: note, reviewedBy: admin.userId, reviewedAt: new Date(), completedAt: new Date() }, { transaction: t });
    await RecheckAssignment.update({ teacherNote: note, completedAt: new Date() }, { where: { requestId: request.requestId }, transaction: t });
    await notifyAll(
      [{ instituteId, userId: request.studentId, type: "RECHECK_REJECTED", title: "Recheck not accepted", message: `Your recheck for ${examLabel(exam)} was not accepted: ${note}`, referenceId: request.requestId }],
      t
    );
  });
  return { requestId: request.requestId, status: "Rejected" };
};

/** Teacher: rechecks assigned to me (student identity masked). */
const myRechecks = async (teacher: any, query: any) => {
  const { page, limit, offset } = paging(query, 10);
  const open = clean(query?.state) !== "done";
  const mine = { instituteId: teacher.instituteId, teacherId: teacher.userId };
  const [{ rows, count }, openCount, doneCount] = await Promise.all([
    RecheckAssignment.findAndCountAll({
      where: { ...mine, completedAt: open ? null : { [Op.ne]: null } },
      order: [["assignedAt", "DESC"]],
      limit,
      offset,
    }),
    RecheckAssignment.count({ where: { ...mine, completedAt: null } }),
    RecheckAssignment.count({ where: { ...mine, completedAt: { [Op.ne]: null } } }),
  ]);
  const requests = rows.length ? await RecheckRequest.findAll({ where: { requestId: { [Op.in]: rows.map((r) => r.requestId) } } }) : [];
  const evaluations = requests.length
    ? await AIEvaluation.findAll({ where: { evaluationId: { [Op.in]: requests.map((r) => r.evaluationId) } }, attributes: ["evaluationId", "sheetId", "totalScore"] })
    : [];
  const evalById = new Map(evaluations.map((e) => [e.evaluationId, e]));
  const decorated = await decorateRechecks(requests, true);
  return {
    requests: decorated.map((d: any) => {
      const req = requests.find((r) => r.requestId === d.requestId);
      const ev = req ? evalById.get(req.evaluationId) : undefined;
      return { ...d, sheetId: ev?.sheetId ?? null, currentScore: ev?.totalScore == null ? null : Number(ev.totalScore) };
    }),
    summary: { open: openCount, done: doneCount },
    pagination: pageInfo(count, page, limit),
  };
};

/**
 * Teacher sends their recheck decision: the final marks (the same marks keep them) and a
 * remark. Nothing changes yet: an admin approves it (approveRecheck), and only then does the
 * result change and the student hear; or sends it back with a note (returnRecheck).
 */
const completeRecheck = async (teacher: any, requestId: string, body: any) => {
  const instituteId = teacher.instituteId;
  const note = clean(body?.note).slice(0, 1000) || null;
  const request = await RecheckRequest.findOne({ where: { requestId: clean(requestId), instituteId } });
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, "Recheck request not found.");
  const exam = await requireExam(instituteId, request.examId);

  const outcome = await sequelize.transaction(async (t) => {
    const locked = await RecheckRequest.findOne({ where: { id: request.id }, transaction: t, lock: t.LOCK.UPDATE });
    if (!locked || locked.status !== "Under Review") throw new ApiError(httpStatus.CONFLICT, "This recheck is not open for review.");
    const assignment = await RecheckAssignment.findOne({ where: { requestId: request.requestId }, transaction: t, lock: t.LOCK.UPDATE });
    // Only the teacher it was sent to decides; the admin approves.
    if (!assignment || assignment.teacherId !== teacher.userId) throw new ApiError(httpStatus.FORBIDDEN, "This recheck is not assigned to you.");

    // Re-evaluated on the evaluation screen: the decision is that draft (its question-wise
    // marks and total). Otherwise the teacher gives the final total here.
    const draft = assignment.draft?.evaluations?.length || assignment.draft?.status === "Pending" ? assignment.draft : null;
    if (draft?.status === "Pending") throw new ApiError(httpStatus.CONFLICT, "The AI is still re-evaluating this sheet. Send your decision once it has finished.");
    const revised = draft ? Number(draft.totalScore) : Number(body?.revisedScore);
    if (!Number.isFinite(revised) || revised < 0 || revised > exam.totalMarks) {
      throw new ApiError(httpStatus.BAD_REQUEST, `Marks must be between 0 and ${exam.totalMarks}.`);
    }

    const evaluation = await AIEvaluation.findOne({ where: { evaluationId: request.evaluationId }, attributes: ["totalScore", "evaluations"], transaction: t });
    const previous = evaluation?.totalScore == null ? null : Number(evaluation.totalScore);
    const marks = round2(revised);
    const changes = draft ? questionChanges(evaluation?.evaluations, draft.evaluations) : [];
    const changed = previous == null || Math.abs(previous - marks) >= 0.005;
    // Every change of a published mark says why (Marks & grading → Changes).
    if ((changed || changes.length) && (note ?? "").length < 3) throw new ApiError(httpStatus.BAD_REQUEST, "Say why the marks change; the admin approves it and the student reads it.");
    await assignment.update(
      { previousScore: assignment.previousScore ?? previous, revisedScore: marks, teacherNote: note, changes: changes.length ? changes : null, completedAt: new Date() },
      { transaction: t }
    );
    await locked.update({ status: "Awaiting Approval" }, { transaction: t });

    const label = examLabel(exam);
    const adminIds = [assignment.assignedBy, ...(await instituteAdminIds(instituteId, t))];
    await notifyAll(
      Array.from(new Set(adminIds)).map((userId) => ({
        instituteId,
        userId,
        type: "RECHECK_DECIDED",
        title: "Recheck decision to approve",
        message: `${teacher.userName ?? "The teacher"} rechecked ${label}: ${changed ? `${previous ?? "—"} → ${marks}` : `marks stay at ${marks}`}${changes.length ? ` (${describeChanges(changes)})` : ""}. Approve it to publish, or send it back.`,
        referenceId: request.requestId,
      })),
      t
    );
    return { previous, proposed: marks, changed, changes };
  });
  return { requestId: request.requestId, status: "Awaiting Approval", ...outcome };
};

/**
 * Admin approves a teacher's recheck decision: the new marks (when they differ) go into the
 * evaluation and the published result, the change is logged with the teacher who made it and
 * the admin who approved it, and the student and the teacher are told.
 */
const approveRecheck = async (admin: any, requestId: string) => {
  const instituteId = admin.instituteId;
  const request = await RecheckRequest.findOne({ where: { requestId: clean(requestId), instituteId } });
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, "Recheck request not found.");
  const exam = await requireExam(instituteId, request.examId);
  const { gradingScale } = await settingsOf(instituteId);

  const outcome = await sequelize.transaction(async (t) => {
    const locked = await RecheckRequest.findOne({ where: { id: request.id }, transaction: t, lock: t.LOCK.UPDATE });
    if (!locked || locked.status !== "Awaiting Approval") throw new ApiError(httpStatus.CONFLICT, "This recheck has no decision waiting for approval.");
    const assignment = await RecheckAssignment.findOne({ where: { requestId: request.requestId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!assignment || assignment.revisedScore == null) throw new ApiError(httpStatus.CONFLICT, "The teacher's decision is missing. Send it back to them.");

    const evaluation = await AIEvaluation.findOne({ where: { evaluationId: request.evaluationId }, transaction: t, lock: t.LOCK.UPDATE });
    const previous = evaluation?.totalScore == null ? null : Number(evaluation.totalScore);
    const marks = round2(Number(assignment.revisedScore));
    const changed = previous == null || Math.abs(previous - marks) >= 0.005;
    // A re-evaluation on the evaluation screen brings its question-wise marks too.
    const draft = assignment.draft?.evaluations?.length ? assignment.draft : null;
    const changes = draft ? questionChanges(evaluation?.evaluations, draft.evaluations) : [];
    if (evaluation && draft && (changed || changes.length)) {
      await evaluation.update({ totalScore: marks, evaluations: draft.evaluations, feedback: draft.feedback ?? evaluation.feedback }, { transaction: t });
    } else if (evaluation && changed) {
      await evaluation.update({ totalScore: marks }, { transaction: t });
    }

    const result = await StudentResult.findOne({ where: { examId: request.examId, studentId: request.studentId, isDeleted: false }, transaction: t, lock: t.LOCK.UPDATE });
    if (result && changed) {
      await result.update(
        { ...resultFor(marks, result.totalMarks, result.passingMarks, gradingScale), revisedAt: new Date(), revisionCount: result.revisionCount + 1 },
        { transaction: t }
      );
    }
    // Who changed the student's marks (the teacher), who approved it, from what, in which
    // questions, and why.
    if (changed || changes.length) {
      await logMarksChange(
        {
          instituteId,
          what: MARKS_CHANGE.STUDENT,
          source: MARKS_SOURCE.RECHECK,
          changedBy: assignment.teacherId,
          approvedBy: admin.userId,
          oldValue: previous,
          newValue: marks,
          details: changes,
          reason: assignment.teacherNote ?? "Recheck",
          sessionId: exam.sessionId,
          examType: exam.examType,
          examId: exam.examId,
          subjectId: exam.subjectId,
          studentId: request.studentId,
          sheetId: evaluation?.sheetId ?? null,
        },
        t
      );
    }
    // The draft is now the live evaluation; what it changed stays on the recheck.
    await assignment.update({ approvedBy: admin.userId, approvedAt: new Date(), changes: changes.length ? changes : assignment.changes, draft: null }, { transaction: t });
    await locked.update(
      { status: "Completed", decisionNote: assignment.teacherNote, reviewedBy: admin.userId, reviewedAt: new Date(), completedAt: new Date() },
      { transaction: t }
    );

    const label = examLabel(exam);
    await notifyAll(
      [
        {
          instituteId,
          userId: request.studentId,
          type: "RECHECK_COMPLETED",
          title: "Recheck completed",
          message: changed
            ? `Your recheck for ${label} is done. Marks changed from ${previous ?? "—"} to ${marks}.`
            : `Your recheck for ${label} is done. Your marks stay at ${marks}.`,
          referenceId: request.requestId,
        },
        {
          instituteId,
          userId: assignment.teacherId,
          type: "RECHECK_APPROVED",
          title: "Recheck decision approved",
          message: `Your recheck decision for ${label} was approved and published${changed ? ` (${previous ?? "—"} → ${marks})` : " (no change)"}.`,
          referenceId: request.requestId,
        },
      ],
      t
    );
    return { previous, revised: marks, changed };
  });
  return { requestId: request.requestId, status: "Completed", ...outcome };
};

/** Admin sends a teacher's recheck decision back with a note; the teacher decides again. */
const returnRecheck = async (admin: any, requestId: string, body: any) => {
  const instituteId = admin.instituteId;
  const note = clean(body?.note).slice(0, 1000);
  if (note.length < 3) throw new ApiError(httpStatus.BAD_REQUEST, "Say what the teacher should look at again.");
  const request = await RecheckRequest.findOne({ where: { requestId: clean(requestId), instituteId } });
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, "Recheck request not found.");
  const exam = await requireExam(instituteId, request.examId);

  await sequelize.transaction(async (t) => {
    const locked = await RecheckRequest.findOne({ where: { id: request.id }, transaction: t, lock: t.LOCK.UPDATE });
    if (!locked || locked.status !== "Awaiting Approval") throw new ApiError(httpStatus.CONFLICT, "This recheck has no decision waiting for approval.");
    const assignment = await RecheckAssignment.findOne({ where: { requestId: request.requestId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!assignment) throw new ApiError(httpStatus.CONFLICT, "This recheck isn't with a teacher.");
    const proposed = assignment.revisedScore == null ? null : Number(assignment.revisedScore);
    // The teacher's draft stays, so they carry on from their own re-evaluation.
    await assignment.update({ revisedScore: null, teacherNote: null, changes: null, completedAt: null, returnNote: note, returnedAt: new Date() }, { transaction: t });
    await locked.update({ status: "Under Review" }, { transaction: t });
    await notifyAll(
      [
        {
          instituteId,
          userId: assignment.teacherId,
          type: "RECHECK_RETURNED",
          title: "Recheck sent back",
          message: `The admin sent back your recheck decision for ${examLabel(exam)}${proposed != null ? ` (${proposed})` : ""}: ${note}`,
          referenceId: request.requestId,
        },
      ],
      t
    );
  });
  return { requestId: request.requestId, status: "Under Review" };
};

// ═════════════════════════════════════════════════════════════════════════════
// SCANNER ⇄ ADMIN — re-opening a completed upload
// ═════════════════════════════════════════════════════════════════════════════
//
// Once a scanner marks an exam's upload complete they can't add sheets. To add a late
// sheet they ask the admin, with a reason; the admin approves (uploading re-opens for the
// same scanner) or rejects it with a note. One open request per exam. Re-opening or
// reassigning the exam under Scanning decides an open request too.

/** A re-open request as the scanner's pages show it. */
const reopenInfo = (r: ScanReopenRequest | null | undefined) =>
  r
    ? { requestId: r.requestId, status: r.status, reason: r.reason, requestedAt: r.createdAt, decidedAt: r.decidedAt, decisionNote: r.decisionNote }
    : null;

/** The latest re-open request by this scanner for each of these assignments (exam sections). */
const latestReopenRequests = async (assignmentIds: string[], scannerId: string) => {
  const found = new Map<string, ScanReopenRequest>();
  if (!assignmentIds.length) return found;
  const rows = await ScanReopenRequest.findAll({ where: { assignmentId: { [Op.in]: assignmentIds }, scannerId }, order: [["createdAt", "DESC"]] });
  for (const r of rows) if (!found.has(r.assignmentId)) found.set(r.assignmentId, r);
  return found;
};

/** The admin and scanner dashboards count open requests: show a change at once. */
const refreshHomes = (instituteId: string) => {
  invalidate(`home:admin:${instituteId}`);
  invalidate(`home:scanner:${instituteId}`);
};

/** Closes a section's open request when the admin re-opens or reassigns it under Scanning. */
const settleOpenReopen = (assignmentId: string, adminId: string, approved: boolean, note: string, transaction: Transaction) =>
  ScanReopenRequest.update(
    { status: approved ? REOPEN_STATUS.APPROVED : REOPEN_STATUS.REJECTED, decidedBy: adminId, decidedAt: new Date(), decisionNote: note },
    { where: { assignmentId, status: REOPEN_STATUS.PENDING }, transaction }
  );

/** Scanner: asks the admin to re-open uploading for a section (`sectionId`) they marked complete. */
const requestReopen = async (user: any, examId: string, body: any) => {
  const reason = clean(body?.reason).slice(0, 500);
  if (reason.length < 5) throw new ApiError(httpStatus.BAD_REQUEST, "Say in a few words why uploading should re-open.");
  const { exam, sections, assignments } = await requireScanAccess(user, examId, body?.sectionId, { forWrite: false });
  // Without a section named: the one section of theirs that is complete.
  const completed = assignments.filter((a) => a.status === SCAN_STATUS.COMPLETED);
  if (!completed.length) throw new ApiError(httpStatus.CONFLICT, "Uploading for this exam is still open; there is nothing to re-open.");
  if (completed.length > 1) throw new ApiError(httpStatus.BAD_REQUEST, "Choose the section to re-open.");
  const target = completed[0];
  const section = sections.find((s) => sectionKey(s.sectionId) === sectionKey(target.sectionId));
  const label = workLabel(exam, [section?.sectionName ?? ""]);

  const request = await sequelize.transaction(async (t) => {
    const assignment = await scannerOfSection(exam.examId, target.sectionId, t, true);
    if (!assignment || assignment.scannerId !== user.userId) {
      throw new ApiError(httpStatus.FORBIDDEN, "This section of the exam is not assigned to you for scanning.");
    }
    if (assignment.status !== SCAN_STATUS.COMPLETED) {
      throw new ApiError(httpStatus.CONFLICT, "Uploading for this section is still open; there is nothing to re-open.");
    }
    if (await publishedCount(exam.examId, t)) {
      throw new ApiError(httpStatus.CONFLICT, "Results of this exam are already published, so its sheets can't change.");
    }
    const open = await ScanReopenRequest.findOne({ where: { assignmentId: assignment.assignmentId, status: REOPEN_STATUS.PENDING }, transaction: t });
    if (open) throw new ApiError(httpStatus.CONFLICT, "You already asked to re-open this section. The admin hasn't answered yet.");

    const created = await ScanReopenRequest.create(
      { requestId: newId("scanReopen"), instituteId: exam.instituteId, examId: exam.examId, assignmentId: assignment.assignmentId, scannerId: user.userId, reason },
      { transaction: t }
    );
    const scanner = await UserModal.findOne({ where: { userId: user.userId }, attributes: ["userName"], transaction: t });
    const admins = Array.from(new Set([assignment.assignedBy, ...(await instituteAdminIds(exam.instituteId, t))]));
    await notifyAll(
      admins.map((userId) => ({
        instituteId: exam.instituteId,
        userId,
        type: "SCAN_REOPEN_REQUESTED",
        title: "Request to re-open an upload",
        message: `${scanner?.userName || "The scanner"} asks to re-open uploading for ${label}: ${preview(reason)}`,
        referenceId: exam.examId,
      })),
      t
    );
    return created;
  });
  refreshHomes(exam.instituteId);
  return { examId: exam.examId, request: reopenInfo(request) };
};

/**
 * Admin: the scanners' requests, open ones first (PENDING), the decided ones (DECIDED), or ALL
 * (newest first). Every open request is listed; decided ones, the newest DECIDED_SHOWN.
 * ?sessionId (&examType) keeps the requests, and the counts, to that session's exams.
 */
const listReopenRequests = async (admin: any, query: any) => {
  const instituteId = admin.instituteId;
  const view = clean(query?.status).toUpperCase() || "PENDING";
  const scope: any = { instituteId, ...examsInScope(instituteId, query) };
  const decided = { [Op.in]: [REOPEN_STATUS.APPROVED, REOPEN_STATUS.REJECTED] };

  const [open, closed, byStatus] = await Promise.all([
    view === "DECIDED" ? [] : ScanReopenRequest.findAll({ where: { ...scope, status: REOPEN_STATUS.PENDING }, order: [["createdAt", view === "PENDING" ? "ASC" : "DESC"]] }),
    view === "PENDING" ? [] : ScanReopenRequest.findAll({ where: { ...scope, status: decided }, order: [["createdAt", "DESC"]], limit: DECIDED_SHOWN }),
    ScanReopenRequest.findAll({
      where: scope,
      attributes: ["status", [sequelize.fn("COUNT", sequelize.col("id")), "n"]],
      group: ["status"],
      raw: true,
    }) as unknown as Promise<{ status: string; n: string }[]>,
  ]);
  const rows = view === "ALL" ? [...open, ...closed].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)) : [...open, ...closed];
  const examIds = [...new Set(rows.map((r) => r.examId))];
  const userIds = [...new Set(rows.flatMap((r) => [r.scannerId, r.decidedBy]).filter(Boolean) as string[])];
  const [exams, users, assignments] = await Promise.all([
    examIds.length ? Exam.findAll({ where: { examId: { [Op.in]: examIds }, instituteId }, include: EXAM_INCLUDES }) : [],
    userIds.length ? UserModal.findAll({ where: { userId: { [Op.in]: userIds } }, attributes: ["userId", "userName"] }) : [],
    rows.length ? ExamScannerAssignment.findAll({ where: { assignmentId: { [Op.in]: [...new Set(rows.map((r) => r.assignmentId))] } } }) : [],
  ]);
  const examById = new Map(exams.map((e: any) => [e.examId, e]));
  const nameOf = new Map(users.map((u: any) => [u.userId, u.userName]));
  // A request is about one section: the one its assignment covered.
  const assignmentOf = new Map(assignments.map((a) => [a.assignmentId, a]));
  const sectionIds = [...new Set(assignments.map((a) => a.sectionId).filter(Boolean) as string[])];
  const sectionNameOf = new Map(
    sectionIds.length ? (await Section.findAll({ where: { sectionId: { [Op.in]: sectionIds } }, attributes: ["sectionId", "sectionName"] })).map((s) => [s.sectionId, s.sectionName]) : []
  );
  const count = (s: string) => Number(byStatus.find((x) => x.status === s)?.n ?? 0);

  return {
    requests: rows.map((r) => {
      const exam: any = examById.get(r.examId);
      const assignment = assignmentOf.get(r.assignmentId);
      const sectionName = exam?.section?.sectionName || (assignment?.sectionId ? sectionNameOf.get(assignment.sectionId) ?? "" : "");
      return {
        ...reopenInfo(r),
        examId: r.examId,
        label: exam ? workLabel(exam, [sectionName]) : "",
        examType: exam?.examType ?? "",
        examDate: exam?.examDate ?? null,
        subjectName: exam?.subject?.subjectName ?? "",
        className: exam?.class?.className ?? "",
        sectionId: assignment?.sectionId ?? exam?.sectionId ?? null,
        sectionName,
        sessionId: exam?.sessionId ?? null,
        sessionName: exam?.session?.sessionName ?? "",
        scannerId: r.scannerId,
        scannerName: nameOf.get(r.scannerId) ?? "",
        decidedByName: r.decidedBy ? (nameOf.get(r.decidedBy) ?? "") : null,
        // Approving needs the same scanner still on the section (else reassign it under Scanning).
        stillAssigned: Boolean(assignment?.isActive && assignment.scannerId === r.scannerId),
        scanStatus: assignment?.isActive ? assignment.status : null,
      };
    }),
    counts: { pending: count(REOPEN_STATUS.PENDING), approved: count(REOPEN_STATUS.APPROVED), rejected: count(REOPEN_STATUS.REJECTED) },
  };
};

/** Admin: approves (uploading re-opens for the scanner) or rejects (with a note) an open request. */
const decideReopen = async (admin: any, requestId: string, approve: boolean, body: any) => {
  const instituteId = admin.instituteId;
  const note = clean(body?.note).slice(0, 500) || null;
  if (!approve && (!note || note.length < 3)) throw new ApiError(httpStatus.BAD_REQUEST, "Tell the scanner why, in a short note.");

  const decided = await sequelize.transaction(async (t) => {
    const request = await ScanReopenRequest.findOne({ where: { requestId, instituteId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!request) throw new ApiError(httpStatus.NOT_FOUND, "That request doesn't exist.");
    if (request.status !== REOPEN_STATUS.PENDING) {
      throw new ApiError(httpStatus.CONFLICT, `This request was already ${request.status === REOPEN_STATUS.APPROVED ? "approved" : "rejected"}.`);
    }
    const exam = await requireExam(instituteId, request.examId);
    const assignment = await ExamScannerAssignment.findOne({ where: { assignmentId: request.assignmentId }, transaction: t, lock: t.LOCK.UPDATE });
    const section = assignment?.sectionId ? await Section.findOne({ where: { sectionId: assignment.sectionId }, attributes: ["sectionName"], transaction: t }) : null;

    if (approve) {
      // Lock the exam row so publishing can't slip in between.
      await Exam.findOne({ where: { examId: exam.examId }, transaction: t, lock: t.LOCK.UPDATE });
      if (await publishedCount(exam.examId, t)) {
        throw new ApiError(httpStatus.CONFLICT, "Results of this exam are already published. Unpublish them first, or reject the request.");
      }
      if (!assignment?.isActive || assignment.scannerId !== request.scannerId) {
        throw new ApiError(httpStatus.CONFLICT, "This section is no longer with that scanner. Reject the request, or give the section to them again under Scanning.");
      }
      if (assignment.status === SCAN_STATUS.COMPLETED) {
        await assignment.update({ status: SCAN_STATUS.ASSIGNED, completedAt: null, completedBy: null }, { transaction: t });
      }
    }

    await request.update(
      { status: approve ? REOPEN_STATUS.APPROVED : REOPEN_STATUS.REJECTED, decidedBy: admin.userId, decidedAt: new Date(), decisionNote: note },
      { transaction: t }
    );
    const label = workLabel(exam, [section?.sectionName ?? ""]);
    await notifyAll(
      [
        approve
          ? {
              instituteId,
              userId: request.scannerId,
              type: "SCAN_REOPENED",
              title: "Upload re-opened",
              message: `The admin re-opened uploading for ${label}.${note ? ` Note: ${preview(note)}` : ""} Mark it complete again when you're done.`,
              referenceId: exam.examId,
            }
          : {
              instituteId,
              userId: request.scannerId,
              type: "SCAN_REOPEN_REJECTED",
              title: "Re-open request declined",
              message: `The admin didn't re-open uploading for ${label}: ${preview(note ?? "")}`,
              referenceId: exam.examId,
            },
      ],
      t
    );
    return request;
  });
  refreshHomes(instituteId);
  return { examId: decided.examId, request: reopenInfo(decided) };
};

const approveReopen = (admin: any, requestId: string, body: any) => decideReopen(admin, requestId, true, body);
const rejectReopen = (admin: any, requestId: string, body: any) => decideReopen(admin, requestId, false, body);

export default {
  listPipeline,
  examCounts,
  getTimeline,
  listScanners,
  assignScanner,
  unassignScanner,
  myScanExams,
  scanRoster,
  setAttendance,
  completeScan,
  publishResults,
  unpublishResults,
  listResults,
  myResults,
  myResultDetail,
  myClaims,
  myRecheckPolicy,
  myReportCard,
  createRecheck,
  listRechecks,
  assignRecheck,
  rejectRecheck,
  myRechecks,
  completeRecheck,
  approveRecheck,
  returnRecheck,
  requestReopen,
  listReopenRequests,
  approveReopen,
  rejectReopen,
};
