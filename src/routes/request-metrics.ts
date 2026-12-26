import { Router, type IRouter } from "express";
import { authMiddleware } from "../middlewares/auth.js";
import { getRequestMetricsSnapshot } from "../lib/request-metrics.js";

const router: IRouter = Router();

router.get("/admin/request-metrics", authMiddleware, (_req, res) => {
  res.json(getRequestMetricsSnapshot());
});

export default router;
