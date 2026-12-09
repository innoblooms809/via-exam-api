import Joi from "joi";

const id = Joi.string().trim().max(64).pattern(/^[A-Za-z0-9_-]+$/);

// The chosen sections of a whole-class exam to take the evaluator off: their ids, "" for students
// without a section. At least one; "Remove evaluator" (every section) is DELETE /exams/:examId.
const removeSections = {
  params: Joi.object({ examId: id.required() }),
  body: Joi.object({ sectionIds: Joi.array().items(id.allow("")).min(1).max(100).unique().required() }),
};

export default { removeSections };
