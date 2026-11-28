
import test from "node:test";
import assert from "node:assert/strict";
import { calculateSeasonScores } from "./score-tanking.js";

function makeTeam(overrides = {}) {
  return {
    rosterId: 1,
    managerName: "Test Manager",
    starters: ["starter"],
    benchPlayers: ["bench"],
    playerPoints: {
      starter: 10,
      bench: 10
    },
    playerInfo: {
      starter: { position: "RB" },
      bench: { position: "RB" }
    },
    projections: {},
    benchPoints: 10,
    starterPoints: 10,
    potentialPoints: 20,
    matchup: {
      matchupId: 1,
      points: 10,
      startersPoints: 10,
      benchPoints: 10,
      opponentPoints: 15,
      result: "loss",
      lost: true
    },
    ...overrides
  };
}

function makeWeek(week, team) {
  return {
    week,
    teams: [team]
  };
}

function score(team, weeks = [makeWeek(1, team)], availability = []) {
  return calculateSeasonScores(
    weeks,
    [{ rosterId: 1, managerName: "Test Manager" }],
    [],
    availability
  )[0];
}

test("new scoring model has only three categories", () => {
  const result = score(makeTeam());

  assert.ok("inactivePlayersStarted" in result.categories);
  assert.ok("betterPlayersBenched" in result.categories);
  assert.ok("pointsLeftOnBench" in result.categories);

  assert.ok(!("lineupEfficiency" in result.categories));
});

test("inactive starter scores only with a saved availability snapshot", () => {
  const team = makeTeam({
    playerInfo: {
      starter: { position: "RB", injuryStatus: "OUT" },
      bench: { position: "RB" }
    }
  });

  const noSnapshot = score(team);
  assert.equal(noSnapshot.categories.inactivePlayersStarted, 0);

  const availability = [{
    week: 1,
    rosterId: 1,
    starters: ["starter"],
    flagged: [{ playerId: "starter", status: "OUT" }],
    playerInfo: {
      starter: { position: "RB", injuryStatus: "OUT" }
    },
    capturedAt: "2026-11-27T12:00:00Z"
  }];

  const withSnapshot = score(
    team,
    [makeWeek(1, team)],
    availability
  );

  assert.equal(withSnapshot.categories.inactivePlayersStarted, 1);
});

test("better player benched qualifies with a same-position projection gap of at least four", () => {
  const team = makeTeam({
    projections: {
      starter: { points: 8, position: "RB" },
      bench: { points: 12, position: "RB" }
    }
  });

  const result = score(team);

  assert.equal(result.categories.betterPlayersBenched, 1);
});

test("better player benched does not qualify below a four-point projection gap", () => {
  const team = makeTeam({
    projections: {
      starter: { points: 9, position: "RB" },
      bench: { points: 12, position: "RB" }
    }
  });

  const result = score(team);

  assert.equal(result.categories.betterPlayersBenched, 0);
});

test("better player benched does not compare different positions", () => {
  const team = makeTeam({
    projections: {
      starter: { points: 8, position: "RB" },
      bench: { points: 16, position: "WR" }
    }
  });

  const result = score(team);

  assert.equal(result.categories.betterPlayersBenched, 0);
});

test("points left on bench qualifies when at least 25 percent is left and the team loses", () => {
  const team = makeTeam({
    starterPoints: 60,
    benchPoints: 25,
    potentialPoints: 85,
    matchup: {
      matchupId: 1,
      points: 60,
      startersPoints: 60,
      benchPoints: 25,
      opponentPoints: 70,
      result: "loss",
      lost: true
    }
  });

  const result = score(team);

  assert.equal(result.categories.pointsLeftOnBench, 1);
});

test("points left on bench does not qualify when the team wins", () => {
  const team = makeTeam({
    starterPoints: 60,
    benchPoints: 30,
    potentialPoints: 90,
    matchup: {
      matchupId: 1,
      points: 60,
      startersPoints: 60,
      benchPoints: 30,
      opponentPoints: 50,
      result: "win",
      lost: false
    }
  });

  const result = score(team);

  assert.equal(result.categories.pointsLeftOnBench, 0);
});

test("points left on bench does not qualify below the 25 percent threshold", () => {
  const team = makeTeam({
    starterPoints: 75,
    benchPoints: 20,
    potentialPoints: 95,
    matchup: {
      matchupId: 1,
      points: 75,
      startersPoints: 75,
      benchPoints: 20,
      opponentPoints: 80,
      result: "loss",
      lost: true
    }
  });

  const result = score(team);

  assert.equal(result.categories.pointsLeftOnBench, 0);
});

test("each category is capped at four points", () => {
  const team = makeTeam({
    projections: {
      starter: { points: 5, position: "RB" },
      bench: { points: 15, position: "RB" }
    },
    playerInfo: {
      starter: { position: "RB", injuryStatus: "OUT" },
      bench: { position: "RB" }
    },
    starterPoints: 50,
    benchPoints: 30,
    potentialPoints: 80,
    matchup: {
      matchupId: 1,
      points: 50,
      startersPoints: 50,
      benchPoints: 30,
      opponentPoints: 60,
      result: "loss",
      lost: true
    }
  });

  const weeks = Array.from(
    { length: 8 },
    (_, index) => makeWeek(index + 1, {
      ...team,
      matchup: {
        ...team.matchup,
        matchupId: index + 1
      }
    })
  );

  const availability = weeks.map(week => ({
    week: week.week,
    rosterId: 1,
    starters: ["starter"],
    flagged: [{ playerId: "starter", status: "OUT" }],
    playerInfo: team.playerInfo,
    capturedAt: "2026-11-27T12:00:00Z"
  }));

  const result = score(team, weeks, availability);

  assert.equal(result.categories.inactivePlayersStarted, 4);
  assert.equal(result.categories.betterPlayersBenched, 4);
  assert.equal(result.categories.pointsLeftOnBench, 4);
  assert.equal(result.total, 12);
});

test("all directory teams remain on the scoreboard, including teams with zero points", () => {
  const directory = [
    { rosterId: 1, managerName: "A" },
    { rosterId: 2, managerName: "B" }
  ];

  const result = calculateSeasonScores(
    [],
    directory,
    [],
    []
  );

  assert.equal(result.length, 2);
  assert.equal(result.find(team => team.rosterId === 2).total, 0);
});
