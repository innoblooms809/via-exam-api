import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import httpStatus from "http-status";
import config from "../../../config/config";
import ContactService from "../../../services/contact/contact.service";

// Public: the landing page's "Get in touch" form (no sign-in). Every submission counts toward
// the limit, valid or not, so the form can't be used to flood the team inbox.
// RATE_LIMIT_CONTACT_MAX messages (default 5) per RATE_LIMIT_CONTACT_WINDOW_MINUTES (default 60).
const router = Router();

const { contactMax, contactWindowMinutes } = config.rateLimit;
const waitText = contactWindowMinutes === 60 ? "an hour" : `${contactWindowMinutes} minutes`;

const contactLimiter = rateLimit({
  windowMs: contactWindowMinutes * 60 * 1000,
  max: contactMax,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === "test" || !config.rateLimit.enabled,
  handler: (_req, res) =>
    res.status(httpStatus.TOO_MANY_REQUESTS).json({
      error: true,
      statusCode: httpStatus.TOO_MANY_REQUESTS,
      message: `You've sent several messages already. Please try again in ${waitText}, or email us directly.`,
    }),
});

// POST /v1/contact  { name, institution, email, message, website (hidden, must be empty) }
router.post("/", contactLimiter, async (req: Request, res: Response) => {
  const result = await ContactService.submitEnquiry(req.body, { ip: req.ip, userAgent: req.headers["user-agent"] });
  return res.status(result.statusCode).json(result);
});

export default router;
