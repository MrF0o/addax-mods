// SPDX-License-Identifier: GPL-3.0-only

/**
 * Iron Chests
 *
 * A port of Iron Chests by cpw, alexbegt and progwml6
 * (GPL-3.0, https://github.com/progwml6/ironchest). The chest and upgrade
 * textures, the chest sizes, the recipes and the upgrade paths are taken from
 * the original mod. This file is licensed under the GNU General Public License
 * v3.0; see LICENSE.
 *
 * Adds six chests that hold more than a wooden chest, a one-slot Dirt Chest,
 * and upgrade items that turn a placed chest into a bigger one without moving
 * its contents.
 */

import {
  ActionResult,
  Block,
  BlockEntity,
  BlockEntityRenderer,
  creative,
  DisplayList,
  events,
  Item,
  recipes,
  registries,
  tags,
  world,
} from "mcpe";

const MOD_ID = "ironchests";
const WOODEN_CHEST = "minecraft:chest";

/**
 * The chest tiers.
 *
 * - `size`: number of slots.
 * - `latch`: block whose texture is used for the latch on the front.
 * - `scrolls`: the chest has more slots than the largest vanilla chest screen
 *   (54), so it uses its own scrolling layout from `ui/<tier>_chest.json`.
 * - `translucent`: the chest texture has see-through parts.
 */
const TIERS = {
  copper: { name: "Copper Chest", size: 45, latch: "minecraft:copper_block" },
  iron: { name: "Iron Chest", size: 54, latch: "minecraft:iron_block" },
  gold: { name: "Gold Chest", size: 81, latch: "minecraft:gold_block", scrolls: true },
  diamond: { name: "Diamond Chest", size: 108, latch: "minecraft:diamond_block", scrolls: true },
  crystal: {
    name: "Crystal Chest",
    size: 108,
    latch: "minecraft:quartz_block",
    scrolls: true,
    translucent: true,
  },
  obsidian: { name: "Obsidian Chest", size: 108, latch: "minecraft:obsidian", scrolls: true },
  dirt: { name: "Dirt Chest", size: 1, latch: "minecraft:dirt" },
};

/** Item tags of this mod used as recipe ingredients, and the items each one holds. */
const INGREDIENT_TAGS = {
  glass: [
    "minecraft:glass",
    "minecraft:tinted_glass",
    ...[
      "white",
      "orange",
      "magenta",
      "light_blue",
      "yellow",
      "lime",
      "pink",
      "gray",
      "light_gray",
      "cyan",
      "purple",
      "blue",
      "brown",
      "green",
      "red",
      "black",
    ].map((color) => `minecraft:${color}_stained_glass`),
  ],
  wooden_chests: ["minecraft:chest", "minecraft:trapped_chest"],
  dirt: ["minecraft:dirt", "minecraft:coarse_dirt", "minecraft:podzol"],
};

const ingredientTag = (name) => `${MOD_ID}:${name}`;

/**
 * The upgrade items: the tier each one applies to ("wood" is the vanilla
 * chest) and the tier it produces. Each one's icon is
 * `textures/items/<from>_<to>_upgrade.png`.
 */
const UPGRADES = {
  wood_to_copper: {
    name: "Wood to Copper Chest Upgrade",
    from: "wood",
    to: "copper",
  },
  wood_to_iron: {
    name: "Wood to Iron Chest Upgrade",
    from: "wood",
    to: "iron",
  },
  copper_to_iron: {
    name: "Copper to Iron Chest Upgrade",
    from: "copper",
    to: "iron",
  },
  iron_to_gold: {
    name: "Iron to Gold Chest Upgrade",
    from: "iron",
    to: "gold",
  },
  gold_to_diamond: {
    name: "Gold to Diamond Chest Upgrade",
    from: "gold",
    to: "diamond",
  },
  diamond_to_crystal: {
    name: "Diamond to Crystal Chest Upgrade",
    from: "diamond",
    to: "crystal",
  },
  diamond_to_obsidian: {
    name: "Diamond to Obsidian Chest Upgrade",
    from: "diamond",
    to: "obsidian",
  },
};

/** Block (and item) id of a tier's chest. */
const chestId = (tier) => `${MOD_ID}:${tier}_chest`;

/** Item id of an upgrade, given its key in {@link UPGRADES}. */
const upgradeId = (key) => `${MOD_ID}:${key}_chest_upgrade`;

const upgradeByItemId = new Map(
  Object.entries(UPGRADES).map(([key, upgrade]) => [upgradeId(key), upgrade]),
);

/** Returns the tier of a chest block ("wood" for the vanilla chest), or null for other blocks. */
function tierOfBlock(blockId) {
  if (blockId === WOODEN_CHEST) return "wood";
  return Object.keys(TIERS).find((tier) => chestId(tier) === blockId) ?? null;
}

/** Horizontal directions, in the order used by the game's cardinal direction block state. */
const CARDINAL_DIRECTIONS = ["south", "west", "north", "east"];
const VANILLA_FACING_STATE = "minecraft:cardinal_direction";
const DEFAULT_FACING = "north";

/**
 * The direction a chest faces when placed by a player looking along `yaw`
 * (0 is south, 90 is west): towards the player, opposite to the view.
 */
function facingForYaw(yaw) {
  const quarterTurns = Math.round(yaw / 90);
  const lookIndex = ((quarterTurns % 4) + 4) % 4;
  return CARDINAL_DIRECTIONS[(lookIndex + 2) % 4];
}

/**
 * The direction a placed chest faces. The mod's chests store it by name in
 * their `facing` state; the vanilla chest stores an index.
 */
function facingOfState(state) {
  const facing = state.get("facing");
  if (typeof facing === "string") return facing;

  const index = state.get(VANILLA_FACING_STATE);
  return CARDINAL_DIRECTIONS[index] ?? DEFAULT_FACING;
}

/**
 * Decides which slot of the upgraded chest each item stack moves to.
 *
 * Stacks keep their slot numbers when all of them exist in the new chest.
 * Otherwise they are packed from slot 0 in their original order.
 *
 * @param {number[]} filledSlots - occupied slots of the old chest, ascending
 * @param {number} newSize - number of slots in the new chest
 * @returns {number[] | null} the target slot of each stack, or null when the
 *   new chest cannot hold them all
 */
function planSlots(filledSlots, newSize) {
  if (filledSlots.length > newSize) return null;
  if (filledSlots.every((slot) => slot < newSize)) return [...filledSlots];
  return filledSlots.map((_, index) => index);
}

/**
 * The whole stack in a slot (count, damage, enchantments and name), or null.
 * Launcher 0.3 reads it with `getStack`, where `get` gives only the item and
 * count; later launchers read it with `get`.
 */
function wholeStack(container, slot) {
  return typeof container.getStack === "function" ? container.getStack(slot) : container.get(slot);
}

/**
 * Replaces the chest at `pos` with the chest of `tier`, keeping its contents
 * and facing.
 *
 * @returns {true | string} true on success, otherwise a message for the player.
 *   Nothing is changed in that case.
 */
function upgradeChest(dimension, pos, state, tier) {
  const target = TIERS[tier];

  const oldContainer = dimension.getContainer(pos);
  if (oldContainer === null) return "This chest cannot be upgraded.";

  const filledSlots = [];
  const stacks = [];
  for (let slot = 0; slot < oldContainer.size; slot++) {
    const stack = wholeStack(oldContainer, slot);
    if (stack !== null) {
      filledSlots.push(slot);
      stacks.push(stack);
    }
  }

  const targetSlots = planSlots(filledSlots, target.size);
  if (targetSlots === null) {
    return `There are more stacks in this chest than the ${target.name} holds.`;
  }

  const facing = facingOfState(state);

  // Empty the old chest first so that replacing the block does not drop its contents.
  for (const slot of filledSlots) {
    oldContainer.set(slot, null);
  }

  if (!dimension.setBlock(pos, chestId(tier))) {
    filledSlots.forEach((slot, index) => oldContainer.set(slot, stacks[index]));
    return "The chest cannot be replaced here.";
  }
  dimension.setBlock(pos, dimension.getBlock(pos).with("facing", facing));

  const newContainer = dimension.getContainer(pos);
  if (newContainer === null) {
    // Not expected to happen. Drop the items rather than lose them.
    const above = { x: pos.x + 0.5, y: pos.y + 1, z: pos.z + 0.5 };
    for (const stack of stacks) {
      world.spawnItem(stack, above, { dimension: dimension.dimension });
    }
    return true;
  }

  stacks.forEach((stack, index) => newContainer.set(targetSlots[index], stack));
  return true;
}

/**
 * Handler of `useBlock`: applies an upgrade item to the chest it is used on.
 * The event fires before the block's own interaction, so a successful upgrade
 * does not also open the chest.
 */
function onUseBlock(ctx) {
  if (ctx.player === null || ctx.stack === null) return;

  const upgrade = upgradeByItemId.get(ctx.stack.item);
  if (upgrade === undefined) return;

  // Used on something other than the chest this upgrade is for: let the interaction proceed.
  if (tierOfBlock(ctx.state.id) !== upgrade.from) return;

  const result = upgradeChest(ctx.world, ctx.pos, ctx.state, upgrade.to);
  if (result !== true) {
    ctx.player.actionbar(result);
    return ActionResult.FAIL;
  }

  if (ctx.player.gameMode !== "creative") {
    const inventory = ctx.player.inventory;
    inventory.remove(inventory.selectedSlot, 1);
  }
  return ActionResult.SUCCESS;
}

/** The latch: a small box on the chest's front face, as `[x1, y1, z1, x2, y2, z2]` in pixels. */
const LATCH_BOX = {
  north: [7, 7, 0, 9, 11, 1],
  south: [7, 7, 15, 9, 11, 16],
  west: [0, 7, 7, 1, 11, 9],
  east: [15, 7, 7, 16, 11, 9],
};

/** Creates the renderer that draws a tier's latch. It is drawn per chest because it follows the facing. */
function createLatchRenderer(tier) {
  return class extends BlockEntityRenderer {
    build(blockEntity) {
      const facing = blockEntity.world === null
        ? DEFAULT_FACING
        : facingOfState(blockEntity.world.getBlock(blockEntity.pos));
      const box = LATCH_BOX[facing] ?? LATCH_BOX[DEFAULT_FACING];
      return new DisplayList().cube(box, TIERS[tier].latch);
    }
  };
}

/** Creates the block entity class of a tier: its container, renderer and screen. */
function createChestEntity(tier) {
  const { size, scrolls } = TIERS[tier];

  class ChestEntity extends BlockEntity {
    /** Drops the contents when the chest is broken, blown up or replaced. */
    onRemoved(reason) {
      const container = this.container;
      if (reason !== "removed" || container === undefined) return;

      const centre = { x: this.pos.x + 0.5, y: this.pos.y + 0.5, z: this.pos.z + 0.5 };
      for (let slot = 0; slot < container.size; slot++) {
        const stack = wholeStack(container, slot);
        if (stack !== null) {
          world.spawnItem(stack, centre, { dimension: this.dimension });
        }
      }
    }
  }

  ChestEntity.container = size;
  ChestEntity.renderer = createLatchRenderer(tier);
  if (scrolls) {
    ChestEntity.screen = { layout: `ui/${tier}_chest.json`, element: `${tier}_screen` };
  }
  return ChestEntity;
}

class ChestBlock extends Block {
  static states = { facing: Block.horizontalFacing() };

  /** Makes a chest face the player who places it. */
  getPlacementState(ctx) {
    const state = super.getPlacementState(ctx);
    const rotation = ctx.player === null ? null : ctx.player.rotation;
    const facing = rotation === null ? DEFAULT_FACING : facingForYaw(rotation.yaw);
    return state.with("facing", facing);
  }
}

function registerChest(tier) {
  const { name, translucent } = TIERS[tier];

  registries.blocks.register(`${tier}_chest`, new ChestBlock(), {
    name,
    category: "items",
    hardness: 3,
    resistance: 3,
    mapColor: "#a7a7a7",
    sounds: "metal",
    solid: false,
    shape: [1, 0, 1, 15, 14, 15],
    tags: ["minecraft:is_pickaxe_item_destructible"],
    model: {
      geometry: "geometry.ironchests.chest",
      textures: { "*": `textures/chest/${tier}_chest.png` },
      renderMethod: translucent ? "blend" : "opaque",
    },
    blockEntity: createChestEntity(tier),
  });
}

function registerUpgrade(key) {
  const { name, from, to } = UPGRADES[key];

  registries.items.register(`${key}_chest_upgrade`, new Item(), {
    name,
    icon: `textures/items/${from}_${to}_upgrade.png`,
    category: "items",
  });
}

function registerRecipes() {
  const COPPER = "minecraft:copper_ingot";
  const IRON = "minecraft:iron_ingot";
  const GOLD = "minecraft:gold_ingot";
  const DIAMOND = "minecraft:diamond";
  const GLASS = `#${ingredientTag("glass")}`;
  const ANY_WOODEN_CHEST = `#${ingredientTag("wooden_chests")}`;
  const DIRT = `#${ingredientTag("dirt")}`;
  const OBSIDIAN = "minecraft:obsidian";
  const PLANKS = "#minecraft:planks";

  const SURROUNDED = ["MMM", "MSM", "MMM"];

  const shaped = (id, pattern, key, result) => recipes.shaped({ id, pattern, key, result });

  // M is the material around the middle; S is the middle (the smaller chest, or planks for an upgrade).
  shaped("vanilla_copper_chest", SURROUNDED, { M: COPPER, S: ANY_WOODEN_CHEST }, chestId("copper"));
  shaped("vanilla_iron_chest", SURROUNDED, { M: IRON, S: ANY_WOODEN_CHEST }, chestId("iron"));
  shaped("vanilla_dirt_chest", SURROUNDED, { M: DIRT, S: ANY_WOODEN_CHEST }, chestId("dirt"));
  shaped(
    "copper_iron_chest",
    ["MGM", "GSG", "MGM"],
    { M: IRON, G: GLASS, S: chestId("copper") },
    chestId("iron"),
  );
  shaped("iron_gold_chest", SURROUNDED, { M: GOLD, S: chestId("iron") }, chestId("gold"));
  shaped(
    "gold_diamond_chest",
    ["GGG", "MSM", "GGG"],
    { G: GLASS, M: DIAMOND, S: chestId("gold") },
    chestId("diamond"),
  );
  shaped(
    "diamond_crystal_chest",
    ["GGG", "GSG", "GGG"],
    { G: GLASS, S: chestId("diamond") },
    chestId("crystal"),
  );
  shaped(
    "diamond_obsidian_chest",
    SURROUNDED,
    { M: OBSIDIAN, S: chestId("diamond") },
    chestId("obsidian"),
  );

  // Upgrades.
  shaped(
    "wood_to_copper_chest_upgrade",
    SURROUNDED,
    { M: COPPER, S: PLANKS },
    upgradeId("wood_to_copper"),
  );
  shaped(
    "wood_to_iron_chest_upgrade",
    SURROUNDED,
    { M: IRON, S: PLANKS },
    upgradeId("wood_to_iron"),
  );
  shaped(
    "copper_to_iron_chest_upgrade",
    ["IGI", "GCG", "IGI"],
    { I: IRON, G: GLASS, C: COPPER },
    upgradeId("copper_to_iron"),
  );
  shaped(
    "iron_to_gold_chest_upgrade",
    ["GGG", "GIG", "GGG"],
    { G: GOLD, I: IRON },
    upgradeId("iron_to_gold"),
  );
  shaped(
    "gold_to_diamond_chest_upgrade",
    ["GGG", "MSM", "GGG"],
    { G: GLASS, M: DIAMOND, S: GOLD },
    upgradeId("gold_to_diamond"),
  );
  shaped(
    "diamond_to_crystal_chest_upgrade",
    ["GGG", "GMG", "GGG"],
    { G: GLASS, M: OBSIDIAN },
    upgradeId("diamond_to_crystal"),
  );
  shaped(
    "diamond_to_obsidian_chest_upgrade",
    ["MMM", "MGM", "MMM"],
    { M: OBSIDIAN, G: GLASS },
    upgradeId("diamond_to_obsidian"),
  );
}

export function onInitialize() {
  const creativeGroup = creative.group("iron_chests", {
    category: "items",
    icon: chestId("iron"),
    name: "Iron Chests",
  });

  for (const tier of Object.keys(TIERS)) {
    registerChest(tier);
    creativeGroup.add(chestId(tier));
  }

  for (const key of Object.keys(UPGRADES)) {
    registerUpgrade(key);
    creativeGroup.add(upgradeId(key));
  }

  for (const [name, items] of Object.entries(INGREDIENT_TAGS)) {
    tags.items.add(ingredientTag(name), ...items);
  }
  registerRecipes();
  events.on("useBlock", onUseBlock);
}
