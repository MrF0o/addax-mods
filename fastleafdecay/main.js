// SPDX-License-Identifier: MIT

/**
 * Fast Leaf Decay
 *
 * In the base game, a leaf block that loses its log is only marked for a decay
 * check (the `update_bit` block state). The check itself runs on the leaf's next
 * random tick, which can be minutes away.
 *
 * This mod runs the same check a few ticks after the leaf is marked, so a felled
 * tree clears right away. The decay rules are not changed: the supported
 * distance from a log, the drops, and the protection of leaves placed by a player
 * (`persistent_bit`) all come from the game.
 */

import { Block, registries } from "mcpe";

/** Leaf blocks handled by the mod. Ids the running game does not have are skipped. */
const LEAF_BLOCKS = [
  "minecraft:oak_leaves",
  "minecraft:spruce_leaves",
  "minecraft:birch_leaves",
  "minecraft:jungle_leaves",
  "minecraft:acacia_leaves",
  "minecraft:dark_oak_leaves",
  "minecraft:mangrove_leaves",
  "minecraft:cherry_leaves",
  "minecraft:pale_oak_leaves",
  "minecraft:azalea_leaves",
  "minecraft:azalea_leaves_flowered",
  "minecraft:orange_poplar_leaves",
  "minecraft:red_poplar_leaves",
  "minecraft:yellow_poplar_leaves",
];

/**
 * Default configuration, written to `storage/config/config.json` on first start.
 * A marked leaf is checked after a random delay between `minDelay` and `maxDelay`
 * game ticks (20 ticks per second).
 */
const DEFAULT_CONFIG = {
  minDelay: 4,
  maxDelay: 11,
};

/** Longest accepted delay: one minute. */
const MAX_DELAY_TICKS = 1200;

/** The settings in effect, set by {@link applySettings} when the mod starts. */
const settings = { ...DEFAULT_CONFIG };

function isValidDelay(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_DELAY_TICKS;
}

/**
 * Validates a configuration object and stores it in {@link settings}.
 * Invalid values fall back to their defaults.
 */
function applySettings(config) {
  const minDelay = isValidDelay(config.minDelay) ? config.minDelay : DEFAULT_CONFIG.minDelay;
  const maxDelay = isValidDelay(config.maxDelay) ? config.maxDelay : DEFAULT_CONFIG.maxDelay;

  settings.minDelay = minDelay;
  settings.maxDelay = Math.max(minDelay, maxDelay);
}

/** A random delay in ticks, within the configured range (inclusive). */
function randomDelay() {
  const range = settings.maxDelay - settings.minDelay + 1;
  return settings.minDelay + Math.floor(Math.random() * range);
}

/** Whether a leaf state is waiting for a decay check and is allowed to decay. */
function isAwaitingDecayCheck(state) {
  return state.get("update_bit") === 1 && state.get("persistent_bit") !== 1;
}

class FastDecayLeaves extends Block {
  /** Schedules the decay check as soon as the game marks the leaf. */
  onStateChange(ctx, oldState) {
    super.onStateChange(ctx, oldState);

    const wasJustMarked = isAwaitingDecayCheck(ctx.state) && !isAwaitingDecayCheck(oldState);
    if (wasJustMarked) {
      ctx.world.scheduleTick(ctx.pos, randomDelay());
    }
  }

  /**
   * Runs the decay check by giving the leaf the random tick it was waiting for.
   * The game either keeps the leaf and clears the mark, or drops its loot and
   * removes it, which in turn marks the neighbouring leaves.
   */
  scheduledTick(ctx) {
    super.scheduledTick(ctx);
    ctx.world.randomTick(ctx.pos);
  }
}

export function onInitialize(mod) {
  applySettings(mod.config(DEFAULT_CONFIG));

  for (const id of LEAF_BLOCKS) {
    registries.blocks.extend(id, new FastDecayLeaves());
  }
}
