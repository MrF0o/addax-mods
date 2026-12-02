// SPDX-License-Identifier: MIT

/**
 * Vein Miner
 *
 * Breaking an ore or a log with a suitable tool while sneaking also breaks the
 * connected blocks of the same kind.
 *
 * Every extra block is broken by the player through the game's normal block
 * breaking, so drops, experience, enchantments (Fortune, Silk Touch, Unbreaking)
 * and tool wear are the same as breaking each block by hand. A vein stops before
 * the tool would break.
 */

import { events, world } from "mcpe";

/** Default configuration, written to `storage/config/config.json` on first start. */
const DEFAULT_CONFIG = {
  /** When a vein starts: "sneak" (only while sneaking), "stand" (only while not sneaking) or "always". */
  activation: "sneak",

  /** Most blocks a single vein breaks, including the block the player broke. */
  maxBlocks: 64,

  /** Blocks broken per game tick (20 ticks per second). The vein spreads outwards from the first block. */
  blocksPerTick: 8,

  /** Also follow blocks that touch only by an edge or a corner. */
  diagonals: true,

  /**
   * Blocks mined as veins. An entry is a block id, or "*suffix" to match every id
   * with that ending. Ores need a tool that makes them drop; logs need a tool that
   * cuts them faster than a bare hand.
   */
  ores: ["*_ore", "minecraft:ancient_debris", "minecraft:gilded_blackstone"],
  logs: ["*_log", "*_stem"],
};

const MAX_BLOCKS_LIMIT = 4096;
const BLOCKS_PER_TICK_LIMIT = 64;
const ACTIVATION_MODES = ["sneak", "stand", "always"];

/** The settings in effect, set by {@link applySettings} when the mod starts. */
const settings = {};

function integerInRange(value, min, max, fallback) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function blockPatterns(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((entry) => typeof entry === "string" && entry !== "" && entry !== "*");
}

/**
 * Validates a configuration object and stores it in {@link settings}.
 * Invalid values fall back to their defaults.
 */
function applySettings(config) {
  settings.activation = ACTIVATION_MODES.includes(config.activation)
    ? config.activation
    : DEFAULT_CONFIG.activation;
  settings.maxBlocks = integerInRange(
    config.maxBlocks,
    1,
    MAX_BLOCKS_LIMIT,
    DEFAULT_CONFIG.maxBlocks,
  );
  settings.blocksPerTick = integerInRange(
    config.blocksPerTick,
    1,
    BLOCKS_PER_TICK_LIMIT,
    DEFAULT_CONFIG.blocksPerTick,
  );
  settings.diagonals = config.diagonals !== false;
  settings.ores = blockPatterns(config.ores, DEFAULT_CONFIG.ores);
  settings.logs = blockPatterns(config.logs, DEFAULT_CONFIG.logs);
}

function matchesAnyPattern(id, patterns) {
  return patterns.some((pattern) =>
    pattern.startsWith("*") ? id.endsWith(pattern.slice(1)) : id === pattern
  );
}

/** Returns "ore" or "log" for a block that can start a vein, otherwise null. */
function veinKindOf(id) {
  if (matchesAnyPattern(id, settings.ores)) return "ore";
  if (matchesAnyPattern(id, settings.logs)) return "log";
  return null;
}

/**
 * Whether two block ids belong to the same vein. Redstone ore has a second,
 * lit block id while it glows; both count as one ore.
 */
function isSameVein(idA, idB) {
  return idA.replace("lit_", "") === idB.replace("lit_", "");
}

/** Offsets to the neighbours of a block: the 6 faces, or all 26 with diagonals. */
function neighbourOffsets(includeDiagonals) {
  const offsets = [];
  for (let x = -1; x <= 1; x++) {
    for (let y = -1; y <= 1; y++) {
      for (let z = -1; z <= 1; z++) {
        const axes = Math.abs(x) + Math.abs(y) + Math.abs(z);
        if (axes === 1 || (includeDiagonals && axes > 1)) {
          offsets.push({ x, y, z });
        }
      }
    }
  }
  return offsets;
}

const positionKey = (pos) => `${pos.x},${pos.y},${pos.z}`;

/**
 * Finds the blocks connected to `start` that belong to the same vein.
 *
 * The search is breadth-first, so the result is ordered from nearest to
 * farthest. `start` itself is not part of the result.
 *
 * @param {(pos: {x: number, y: number, z: number}) => string} getBlockId
 * @param {{x: number, y: number, z: number}} start
 * @param {string} blockId - id of the block at `start`
 * @param {number} limit - most positions to return
 * @param {boolean} includeDiagonals
 * @returns {{x: number, y: number, z: number}[]}
 */
function findVein(getBlockId, start, blockId, limit, includeDiagonals) {
  const offsets = neighbourOffsets(includeDiagonals);
  const visited = new Set([positionKey(start)]);
  const vein = [];
  let frontier = [start];

  while (frontier.length > 0) {
    const nextFrontier = [];
    for (const pos of frontier) {
      for (const offset of offsets) {
        const neighbour = { x: pos.x + offset.x, y: pos.y + offset.y, z: pos.z + offset.z };
        const key = positionKey(neighbour);
        if (visited.has(key)) continue;
        visited.add(key);

        if (!isSameVein(getBlockId(neighbour), blockId)) continue;
        vein.push(neighbour);
        if (vein.length === limit) return vein;
        nextFrontier.push(neighbour);
      }
    }
    frontier = nextFrontier;
  }
  return vein;
}

/**
 * The whole stack in an inventory slot (damage and enchantments included), or
 * null. Launcher 0.3 reads it with `getStack`, where `get` gives only the item
 * and count; later launchers read it with `get`.
 */
function wholeStack(inventory, slot) {
  return typeof inventory.getStack === "function" ? inventory.getStack(slot) : inventory.get(slot);
}

/** The item stack in the player's selected hotbar slot, or null. */
function heldStack(player) {
  const inventory = player.inventory;
  return wholeStack(inventory, inventory.selectedSlot);
}

function isSuitableTool(stack, kind, blockState) {
  if (stack === null) return false;
  return kind === "ore"
    ? stack.isCorrectForDrops(blockState)
    : stack.getMiningSpeed(blockState) > 1;
}

/** Whether the tool has a single use left. Such a tool is spared instead of broken. */
function isAboutToBreak(stack) {
  return stack.maxDamage > 0 && stack.maxDamage - stack.damage <= 1;
}

function isActivatedFor(player) {
  if (settings.activation === "always") return true;

  const requiresSneaking = settings.activation === "sneak";
  return player.isSneaking === requiresSneaking;
}

/**
 * Veins in progress, keyed by player name. One vein per player at a time.
 *
 * A vein is `{ player, dimension, blockId, toolItem, toolSlot, remaining }`,
 * where `remaining` holds the positions still to break, nearest first.
 */
const activeVeins = new Map();

/**
 * True while the mod itself is breaking blocks. Those breaks raise the same
 * event as a player's and must not start veins of their own.
 */
let isBreakingVein = false;

let logMessage = () => {};

function onBlockBroken(ctx) {
  if (isBreakingVein) return;

  const player = ctx.player;
  if (player === null || activeVeins.has(player.name) || !isActivatedFor(player)) return;

  const blockId = ctx.state.id;
  const kind = veinKindOf(blockId);
  if (kind === null || settings.maxBlocks < 2) return;

  const tool = heldStack(player);
  if (!isSuitableTool(tool, kind, ctx.state) || isAboutToBreak(tool)) return;

  const getBlockId = (pos) => ctx.world.getBlock(pos).id;
  const remaining = findVein(
    getBlockId,
    ctx.pos,
    blockId,
    settings.maxBlocks - 1,
    settings.diagonals,
  );
  if (remaining.length === 0) return;

  activeVeins.set(player.name, {
    player,
    dimension: player.dimension,
    blockId,
    toolItem: tool.item,
    toolSlot: player.inventory.selectedSlot,
    remaining,
  });
}

/**
 * Breaks the next blocks of a vein, up to `blocksPerTick`.
 * Returns false once the vein is finished or has to stop.
 */
function continueVein(vein) {
  const player = vein.player;
  if (!player.isLoaded || player.dimension !== vein.dimension) return false;

  const dimension = world.dimension(vein.dimension);
  if (dimension === null) return false;

  for (let broken = 0; broken < settings.blocksPerTick && vein.remaining.length > 0; broken++) {
    // Stop when the player switched slots, swapped the tool, or the tool is down to its last use.
    const inventory = player.inventory;
    const tool = inventory.selectedSlot === vein.toolSlot
      ? wholeStack(inventory, vein.toolSlot)
      : null;
    if (tool === null || tool.item !== vein.toolItem || isAboutToBreak(tool)) return false;

    const pos = vein.remaining.shift();

    // The block may have changed since the vein was found.
    if (!isSameVein(dimension.getBlock(pos).id, vein.blockId)) continue;

    // A refused break (a protected block, for example) is skipped and the vein carries on.
    player.breakBlock(pos, { mine: true });
  }
  return vein.remaining.length > 0;
}

function onServerTick() {
  if (activeVeins.size === 0) return;

  isBreakingVein = true;
  try {
    for (const [playerName, vein] of activeVeins) {
      let hasMore = false;
      try {
        hasMore = continueVein(vein);
      } catch (error) {
        // End the vein so that the same error is not raised again every tick.
        logMessage(`vein of ${playerName} stopped: ${error}`);
      }
      if (!hasMore) activeVeins.delete(playerName);
    }
  } finally {
    isBreakingVein = false;
  }
}

function onPlayerLeave(event) {
  if (event.player) activeVeins.delete(event.player.name);
}

export function onInitialize(mod) {
  logMessage = (text) => mod.log(text);
  applySettings(mod.config(DEFAULT_CONFIG));

  events.on("breakBlock.after", onBlockBroken);
  events.on("serverTick", onServerTick);
  events.on("playerLeave", onPlayerLeave);
}
