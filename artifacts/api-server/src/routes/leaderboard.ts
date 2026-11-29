import { Router, type IRouter } from "express";
import { getMultiplayerLeaderboard, getSoloLeaderboard } from "../lib/stats.js";

const router: IRouter = Router();

router.get("/leaderboard", async (req, res) => {
  try {
    const mode = String(req.query.mode ?? "multiplayer").toLowerCase();
    if (mode === "solo") {
      const rows = await getSoloLeaderboard();
      res.json({ mode: "solo", leaderboard: rows });
      return;
    }
    const rows = await getMultiplayerLeaderboard();
    res.json({ mode: "multiplayer", leaderboard: rows });
  } catch (err) {
    console.error("[leaderboard]", err);
    res.status(500).json({ error: "Failed to load leaderboard" });
  }
});

export default router;
