
/**
 * TCWR Dynasty Tanking Meter
 * 12-point cumulative season index.
 * Three categories, Sleeper data only.
 */

export const SCORE_WEIGHTS = Object.freeze({
  inactivePlayersStarted: 4,
  betterPlayersBenched: 4,
  pointsLeftOnBench: 4
});

export const TOTAL_SCORE_CAP = 12;
export const RED_ALERT_THRESHOLD = 9;

const round1 = n =>
  Math.round((Number(n) + Number.EPSILON) * 10) / 10;

const num = v =>
  Number.isFinite(Number(v)) ? Number(v) : null;

const cleanId = v => String(v ?? '').trim();

/**
 * Category 1:
 * Inactive Player Started
 *
 * Only award evidence when Sleeper status data
 * identifies a starter as unavailable.
 */
export function analyzeInactivePlayersStarted(snapshot, week) {
  if (!snapshot) return null;

  const starters = (snapshot.starters || [])
    .map(cleanId)
    .filter(Boolean);

  const info = snapshot.playerInfo || {};

  const unavailableStatuses = [
    'INACTIVE',
    'OUT',
    'IR',
    'SUSPENDED',
    'PUP',
    'NFI'
  ];

  const unavailable = starters
    .map(id => ({
      playerId: id,
      status: String(info[id]?.injuryStatus || '').toUpperCase()
    }))
    .filter(player =>
      unavailableStatuses.includes(player.status)
    );

  if (!unavailable.length) return null;

  return {
    category: 'inactivePlayersStarted',
    week,
    pointsAwarded: 1,
    players: unavailable,
    observedAt: snapshot.capturedAt || null,
    reason: `Sleeper recorded ${unavailable.length} unavailable player(s) in the starting lineup.`,
    caveat: 'Status must be reviewed against the actual lineup-lock time. A scheduled snapshot alone does not establish what the manager knew.'
  };
}

/**
 * Category 2:
 * Better Player Benched
 *
 * Compares projections at the same position.
 * Requires a minimum 4-point projection difference.
 */
export function analyzeBetterPlayersBenched(team, week) {
  const starters = new Set(
    (team.starters || []).map(String)
  );

  const info = team.playerInfo || {};
  const projections = team.projections || {};

  const normalizePosition = position => {
    const p = String(position || '').toUpperCase();
    return ({ PK: 'K', DST: 'DEF' })[p] || p;
  };

  const candidates = [];

  for (const [benchId, projection] of Object.entries(projections)) {
    if (starters.has(String(benchId))) continue;

    const benchPoints = num(projection?.points);
    const benchPosition = normalizePosition(info[benchId]?.position);

    if (benchPoints === null || !benchPosition) continue;

    for (const starterId of starters) {
      const starterProjection = num(projections[starterId]?.points);
      const starterPosition = normalizePosition(info[starterId]?.position);

      if (starterProjection === null) continue;
      if (!starterPosition || starterPosition !== benchPosition) continue;

      const gap = round1(benchPoints - starterProjection);

      if (gap >= 4) {
        candidates.push({
          benchId,
          starterId,
          benchProjection: benchPoints,
          starterProjection,
          gap
        });
      }
    }
  }

  candidates.sort((a, b) => b.gap - a.gap);

  const best = candidates[0];

  if (!best) return null;

  return {
    category: 'betterPlayersBenched',
    week,
    pointsAwarded: 1,
    ...best,
    reason: `Benched player was projected ${best.gap.toFixed(1)} points higher than a starter at the same position.`,
    caveat: 'Projection data must represent information available before kickoff. Historical projection snapshots are not guaranteed.'
  };
}

/**
 * Category 3:
 * Points Left on Bench
 *
 * Requires a significant percentage of potential
 * roster points to be left on the bench AND a loss.
 *
 * Uses a 25% threshold as the initial rule.
 */
export function analyzePointsLeftOnBench(team, week) {
  const starters = (team.starters || [])
    .map(cleanId)
    .filter(Boolean);

  const points = team.playerPoints || {};
  const starterSet = new Set(starters);

  const starterPoints = starters.reduce(
    (sum, id) => sum + (num(points[id]) ?? 0),
    0
  );

  const benchPoints = Object.entries(points)
    .filter(([id]) => id && !starterSet.has(String(id)))
    .reduce((sum, [, value]) => sum + (num(value) ?? 0), 0);

  const potentialPoints = starterPoints + benchPoints;

  if (potentialPoints <= 0) return null;

  const benchPercentage = round1(
    (benchPoints / potentialPoints) * 100
  );

  const lost = team.loss === true ||
    team.matchupResult === 'loss' ||
    team.result === 'loss';

  if (!lost || benchPercentage < 25) return null;

  return {
    category: 'pointsLeftOnBench',
    week,
    pointsAwarded: 1,
    starterPoints: round1(starterPoints),
    benchPoints: round1(benchPoints),
    potentialPoints: round1(potentialPoints),
    benchPercentage,
    reason: `${benchPercentage.toFixed(1)}% of available roster points were left on the bench in a loss.`,
    caveat: 'This is retrospective performance evidence and does not independently establish intent.'
  };
}

/**
 * Calculate season scores.
 *
 * Every team starts at zero.
 * Each qualifying event adds one point.
 * Each category is capped at four points.
 * Total score is capped at twelve.
 */
export function calculateSeasonScores(
  weeklyData,
  teamDirectory = [],
  rosterPositions = [],
  availabilitySnapshots = []
) {
  const createTeam = team => ({
    rosterId: team.rosterId,
    managerName:
      team.managerName ||
      team.teamName ||
      `Team ${team.rosterId}`,
    username: team.username || '',
    categories: {
      inactivePlayersStarted: 0,
      betterPlayersBenched: 0,
      pointsLeftOnBench: 0
    },
    evidence: [],
    flags: []
  });

  const teams = new Map(
    teamDirectory.map(team => [
      String(team.rosterId),
      createTeam(team)
    ])
  );

  for (const weekData of weeklyData) {
    for (const team of weekData.teams || []) {
      const id = String(team.rosterId);

      if (!teams.has(id)) {
        teams.set(id, createTeam(team));
      }

      const result = teams.get(id);

      const snapshot = availabilitySnapshots.find(
        item =>
          Number(item.week) === Number(weekData.week) &&
          String(item.rosterId) === id
      );

      const inactive = analyzeInactivePlayersStarted(
        snapshot,
        weekData.week
      );

      const better = analyzeBetterPlayersBenched(
        team,
        weekData.week
      );

      const bench = analyzePointsLeftOnBench(
        team,
        weekData.week
      );

      for (const event of [inactive, better, bench]) {
        if (!event) continue;

        const category = event.category;

        if (
          result.categories[category] <
          SCORE_WEIGHTS[category]
        ) {
          const remaining =
            SCORE_WEIGHTS[category] -
            result.categories[category];

          event.pointsAwarded = Math.min(
            event.pointsAwarded,
            remaining
          );

          result.categories[category] = round1(
            result.categories[category] +
            event.pointsAwarded
          );

          result.evidence.push(event);
        }
      }
    }
  }

  return [...teams.values()]
    .map(team => {
      const total = round1(
        Math.min(
          TOTAL_SCORE_CAP,
          Object.values(team.categories).reduce(
            (sum, value) => sum + value,
            0
          )
        )
      );

      let level = 'Normal';

      if (total >= 9) level = 'Commissioner Review';
      else if (total >= 6) level = 'Elevated Concern';
      else if (total >= 3) level = 'Monitor';

      return {
        ...team,
        total,
        level,
        evidence: team.evidence.sort(
          (a, b) => a.week - b.week
        )
      };
    })
    .sort(
      (a, b) =>
        Number(a.rosterId) - Number(b.rosterId)
    );
}
