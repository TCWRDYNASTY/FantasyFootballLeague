
/** TCWR Dynasty Tanking Meter — Sleeper collector and score publisher. */
import admin from "firebase-admin";
import { calculateSeasonScores } from "./score-tanking.js";

const LEAGUE_ID = process.env.SLEEPER_LEAGUE_ID || "1328431789223477248";
const MAX_FANTASY_WEEK = 14;
const SLEEPER_BASE = "https://api.sleeper.app/v1";
const PROJECTIONS_BASE = "https://api.sleeper.com/projections/nfl";
const ROOT = "tankingMeter";

const NAME_TRANSLATOR = {
  mgreg00x: "Matt",
  SanDiegoSuperBurgers: "Sylvester",
  BUNNIESUPBUDDY: "Evelyn",
  BUNNIESUPBUDDYEV: "Evelyn",
  lightmyBONfire: "Bonnie",
  dudenamedtrevor: "Trevor",
  bcanfield0913: "Brittany",
  dianne399: "Dianne",
  LycaonPictus: "Brad",
  EmMack: "Emily",
  DawgPound247: "Brian",
  TB12isDaddy: "An",
  CrazyCougars: "Jess",
  Waddlepenguin: "Nate",
  drvargas: "Steven"
};

const UNAVAILABLE_STATUSES = new Set([
  "OUT", "IR", "SUSPENDED", "PUP", "NFI"
]);

function initializeFirebase() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (!raw) {
      throw new Error("Missing FIREBASE_SERVICE_ACCOUNT_JSON secret.");
    }

    let serviceAccount;
    try {
      serviceAccount = JSON.parse(raw);
    } catch {
      throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.");
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      projectId: process.env.FIREBASE_PROJECT_ID || serviceAccount.project_id
    });
  }

  return admin.firestore();
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": "TCWR-Tanking-Meter/1.0" },
    signal: AbortSignal.timeout(20000)
  });

  if (!response.ok) {
    throw new Error(`API request returned HTTP ${response.status}: ${url}`);
  }

  return response.json();
}

const sleeperGet = path => fetchJson(`${SLEEPER_BASE}${path}`);

const projectionsGet = (season, week, scoringField) =>
  fetchJson(
    `${PROJECTIONS_BASE}/${season}/${week}?season_type=regular&order_by=${encodeURIComponent(scoringField)}`
  );

const asObject = value =>
  value && typeof value === "object" && !Array.isArray(value)
    ? value
    : {};

const numeric = value => {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
};

function normalizeWeekTeam(
  matchup,
  roster,
  userById,
  projectionByPlayer,
  scoringField
) {
  const user = userById.get(roster?.owner_id) || {};
  const username = user.display_name || user.username || "Unknown";

  const starters = Array.isArray(matchup.starters)
    ? matchup.starters.map(String)
    : [];

  const playerPoints = Object.fromEntries(
    Object.entries(asObject(matchup.players_points)).map(([id, value]) => [
      String(id),
      numeric(value)
    ])
  );

  const allPlayerIds = Array.isArray(matchup.players)
    ? matchup.players.map(String)
    : Object.keys(playerPoints);

  const starterSet = new Set(starters);
  const benchPlayers = allPlayerIds.filter(id => !starterSet.has(id));

  const starterPoints = starters.reduce(
    (sum, id) => sum + numeric(playerPoints[id]),
    0
  );

  const benchPoints = benchPlayers.reduce(
    (sum, id) => sum + numeric(playerPoints[id]),
    0
  );

  const playerInfo = {};
  const projections = {};

  for (const playerId of allPlayerIds) {
    const row = projectionByPlayer.get(String(playerId));
    const player = asObject(row?.player);

    const position =
      player.position ||
      row?.position ||
      null;

    const injuryStatus =
      player.injury_status ||
      player.injuryStatus ||
      row?.injury_status ||
      row?.injuryStatus ||
      null;

    playerInfo[String(playerId)] = {
      position,
      injuryStatus,
      team: player.team || row?.team || null
    };

    const projected = asObject(row?.stats);
    const projectionPoints =
      projected[scoringField] ??
      row?.[scoringField];

    if (
      projectionPoints !== undefined &&
      projectionPoints !== null &&
      Number.isFinite(Number(projectionPoints))
    ) {
      projections[String(playerId)] = {
        points: Number(projectionPoints),
        position,
        injuryStatus
      };
    }
  }

  const usernameKey = username;

  return {
    rosterId: matchup.roster_id,
    ownerId: roster?.owner_id || null,
    username,
    managerName: NAME_TRANSLATOR[usernameKey] || username,
    teamName:
      asObject(user.metadata).team_name ||
      NAME_TRANSLATOR[usernameKey] ||
      username,

    starters,
    benchPlayers,
    playerPoints,
    playerInfo,
    projections,

    // These fields allow the scoring engine to compare actual starter
    // production with points left on the bench.
    benchPoints,
    starterPoints,
    potentialPoints: starterPoints + benchPoints,

    matchup: {
      matchupId: matchup.matchup_id ?? null,
      points: numeric(matchup.points),
      startersPoints: numeric(matchup.starters_points ?? starterPoints),
      benchPoints,
      opponentPoints: null,
      result: "unknown",
      lost: false
    },

    // Compatibility fields for scoring engines that read the result
    // from the team object instead of team.matchup.
    result: "unknown",
    lost: false
  };
}

function addMatchupResults(teams) {
  const matchupGroups = new Map();

  for (const team of teams) {
    const matchupId = team.matchup.matchupId;
    if (matchupId === null || matchupId === undefined) continue;

    if (!matchupGroups.has(matchupId)) {
      matchupGroups.set(matchupId, []);
    }

    matchupGroups.get(matchupId).push(team);
  }

  for (const group of matchupGroups.values()) {
    if (group.length !== 2) continue;

    const [teamA, teamB] = group;
    const pointsA = teamA.matchup.points;
    const pointsB = teamB.matchup.points;

    const resultA =
      pointsA > pointsB ? "win" :
      pointsA < pointsB ? "loss" : "tie";

    const resultB =
      pointsB > pointsA ? "win" :
      pointsB < pointsA ? "loss" : "tie";

    teamA.matchup.opponentPoints = pointsB;
    teamB.matchup.opponentPoints = pointsA;

    teamA.matchup.result = resultA;
    teamB.matchup.result = resultB;

    teamA.matchup.lost = resultA === "loss";
    teamB.matchup.lost = resultB === "loss";

    teamA.result = resultA;
    teamB.result = resultB;

    teamA.lost = resultA === "loss";
    teamB.lost = resultB === "loss";
  }

  return teams;
}

async function saveAvailabilitySnapshots(db, season, weekData) {
  for (const team of weekData.teams) {
    const starters = new Set((team.starters || []).map(String));

    const flagged = [...starters]
      .map(playerId => ({
        playerId,
        status: String(
          team.playerInfo?.[playerId]?.injuryStatus || ""
        ).toUpperCase()
      }))
      .filter(item => UNAVAILABLE_STATUSES.has(item.status));

    if (!flagged.length) continue;

    const ref = db
      .collection(ROOT)
      .doc("seasons")
      .collection(season)
      .doc("weeks")
      .collection(String(weekData.week))
      .doc("availability")
      .collection("items")
      .doc(String(team.rosterId));

    // Keep the first observation. Later observations must not overwrite
    // the original evidence for that team and week.
    await db.runTransaction(async tx => {
      const existing = await tx.get(ref);

      if (!existing.exists) {
        tx.create(ref, {
          week: weekData.week,
          rosterId: team.rosterId,
          starters: team.starters,
          playerInfo: team.playerInfo,
          flagged,
          capturedAt: weekData.capturedAt,
          source: "scheduled-sleeper-snapshot"
        });
      }
    });
  }
}

async function main() {
  const db = initializeFirebase();

  const [league, users, rosters, nflState] = await Promise.all([
    sleeperGet(`/league/${LEAGUE_ID}`),
    sleeperGet(`/league/${LEAGUE_ID}/users`),
    sleeperGet(`/league/${LEAGUE_ID}/rosters`),
    sleeperGet("/state/nfl")
  ]);

  if (!Array.isArray(users) || !Array.isArray(rosters)) {
    throw new Error("Unexpected Sleeper league data.");
  }

  if (rosters.length !== 14) {
    console.warn(`Expected 14 rosters; received ${rosters.length}.`);
  }

  const season = String(
    league.season || nflState.season || new Date().getUTCFullYear()
  );

  const displayWeek = Math.min(
    MAX_FANTASY_WEEK,
    Math.max(
      1,
      Number(
        nflState.display_week ??
        nflState.leg ??
        nflState.week
      ) || 1
    )
  );

  const userById = new Map(
    users.map(user => [user.user_id, user])
  );

  const rosterById = new Map(
    rosters.map(roster => [roster.roster_id, roster])
  );

  const scoringSettings = asObject(league.scoring_settings);
  const receptionValue = Number(scoringSettings.rec ?? 0);

  const scoringField =
    receptionValue >= 0.99 ? "pts_ppr" :
    receptionValue >= 0.49 ? "pts_half_ppr" :
    "pts_std";

  const now = new Date();
  const capturedAt = now.toISOString();

  // Collect matchup data for every week through the current display week.
  // Only completed weeks are included in the season scoring calculation.
  const weekNumbers = Array.from(
    { length: displayWeek },
    (_, index) => index + 1
  );

  const weeklyData = [];

  for (const week of weekNumbers) {
    const [matchups, projectionRows] = await Promise.all([
      sleeperGet(`/league/${LEAGUE_ID}/matchups/${week}`),

      projectionsGet(season, week, scoringField).catch(error => {
        console.warn(
          `Week ${week}: historical projections unavailable. ` +
          `Better Player Benched cannot be evaluated from projections ` +
          `for this week. ${error.message}`
        );
        return [];
      })
    ]);

    if (!Array.isArray(matchups)) {
      throw new Error(`Unexpected matchup data for Week ${week}.`);
    }

    const projectionByPlayer = new Map(
      (Array.isArray(projectionRows) ? projectionRows : [])
        .map(row => [
          String(
            row.player_id ??
            row.player?.player_id ??
            row.player?.id ??
            ""
          ),
          row
        ])
        .filter(([id]) => id)
    );

    const teams = matchups.map(item =>
      normalizeWeekTeam(
        item,
        rosterById.get(item.roster_id),
        userById,
        projectionByPlayer,
        scoringField
      )
    );

    addMatchupResults(teams);

    const weekly = {
      schemaVersion: 3,
      source: "sleeper-api",
      leagueId: LEAGUE_ID,
      season,
      week,
      capturedAt,
      teamCount: teams.length,
      scoringField,
      teams
    };

    weeklyData.push(weekly);

    // Keep one current document per week rather than creating duplicates
    // every time the scheduled collector runs.
    await db
      .collection(ROOT)
      .doc("seasons")
      .collection(season)
      .doc("weeks")
      .collection(String(week))
      .doc("latest")
      .set(weekly, { merge: true });
  }

  // Save timestamped snapshots for the in-progress week.
  const currentWeekData = weeklyData.find(
    item => item.week === displayWeek
  );

  if (currentWeekData) {
    const captureId =
      `${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`;

    const capture = {
      ...currentWeekData,
      captureId,
      capturedAt,
      captureType: "scheduled-snapshot"
    };

    await db
      .collection(ROOT)
      .doc("seasons")
      .collection(season)
      .doc("weeks")
      .collection(String(displayWeek))
      .doc("captures")
      .collection("items")
      .doc(captureId)
      .set(capture);

    await db
      .collection(ROOT)
      .doc("seasons")
      .collection(season)
      .doc("weeks")
      .collection(String(displayWeek))
      .doc("latest")
      .set(
        {
          latestCaptureId: captureId,
          latestCapturedAt: capturedAt
        },
        { merge: true }
      );

    await saveAvailabilitySnapshots(
      db,
      season,
      currentWeekData
    );
  }

  const completedWeeks = weeklyData.filter(
    item => item.week < displayWeek
  );

  // Load previously saved availability observations for completed weeks.
  const availabilitySnapshots = [];

  for (const weekData of completedWeeks) {
    const snap = await db
      .collection(ROOT)
      .doc("seasons")
      .collection(season)
      .doc("weeks")
      .collection(String(weekData.week))
      .doc("availability")
      .collection("items")
      .get();

    for (const doc of snap.docs) {
      availabilitySnapshots.push(doc.data());
    }
  }

  const teamDirectory = rosters.map(roster => {
    const user = userById.get(roster.owner_id) || {};
    const username = user.display_name || user.username || "Unknown";

    return {
      rosterId: roster.roster_id,
      username,
      managerName: NAME_TRANSLATOR[username] || username,
      teamName:
        asObject(user.metadata).team_name ||
        NAME_TRANSLATOR[username] ||
        username
    };
  });

  for (const team of teamDirectory) {
    await db
      .collection(ROOT)
      .doc("seasons")
      .collection(season)
      .doc("teams")
      .collection("items")
      .doc(String(team.rosterId))
      .set(team, { merge: true });
  }

  const scores = calculateSeasonScores(
    completedWeeks,
    teamDirectory,
    Array.isArray(league.roster_positions)
      ? league.roster_positions
      : [],
    availabilitySnapshots
  );

  const scoreboard = {
    schemaVersion: 2,
    leagueId: LEAGUE_ID,
    leagueName: league.name || "TCWR Dynasty",
    season,
    currentWeek: displayWeek,
    completedThroughWeek: displayWeek - 1,
    capturedAt,
    teamCount: scores.length,
    categories: [
      "inactivePlayersStarted",
      "betterPlayersBenched",
      "pointsLeftOnBench"
    ],
    maximumScore: 12,
    scoreBands: {
      normal: { min: 0, max: 2 },
      monitor: { min: 3, max: 5 },
      elevatedConcern: { min: 6, max: 8 },
      commissionerReview: { min: 9, max: 12 }
    },
    teams: scores
  };

  await db
    .collection(ROOT)
    .doc("scoreboard")
    .set(scoreboard);

  await db
    .collection(ROOT)
    .doc("latest")
    .set(
      {
        season,
        week: displayWeek,
        capturedAt,
        teamCount: rosters.length,
        source: "sleeper-api",
        schemaVersion: 3
      },
      { merge: true }
    );

  const categories = [
    "inactivePlayersStarted",
    "betterPlayersBenched",
    "pointsLeftOnBench"
  ];

  const categoryEventCounts = Object.fromEntries(
    categories.map(category => [
      category,
      scores.reduce(
        (total, team) =>
          total +
          (team.evidence || []).filter(
            event => event.category === category
          ).length,
        0
      )
    ])
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        projectId:
          process.env.FIREBASE_PROJECT_ID ||
          "from-service-account",
        leagueId: LEAGUE_ID,
        season,
        currentWeek: displayWeek,
        completedWeeksScored: completedWeeks.length,
        teamsScored: scores.length,
        categoryEventCounts,
        scoringField,
        firestoreScoreboardPath: `${ROOT}/scoreboard`,
        capturedAt
      },
      null,
      2
    )
  );
}

main().catch(error => {
  console.error("Tanking Meter collection/scoring failed:", error);
  process.exitCode = 1;
});
