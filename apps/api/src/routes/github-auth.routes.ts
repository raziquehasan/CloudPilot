import { Router } from "express";
import {
  githubCallback,
  githubLogout,
  githubMe,
  githubStart,
} from "../controllers/github-auth.controller.js";
import { requireAuth, requireCsrf } from "../middlewares/auth.middleware.js";
import { oauthRateLimiter } from "../middlewares/rate-limit.middleware.js";

export const githubAuthRouter = Router();

githubAuthRouter.get("/start", oauthRateLimiter, githubStart);
githubAuthRouter.get("/callback", oauthRateLimiter, githubCallback);
githubAuthRouter.get("/me", githubMe);
githubAuthRouter.post("/logout", requireAuth, requireCsrf, githubLogout);
