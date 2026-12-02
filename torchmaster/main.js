// SPDX-License-Identifier: MIT

/**
 * Torchmaster
 *
 * A port of Torchmaster by Xalcon (MIT, https://github.com/Xalcon/TorchMaster).
 * The textures, block shapes, recipes and default values are taken from the
 * original mod. See LICENSE and LICENSE.Torchmaster.
 *
 * - Mega Torch: prevents hostile mobs from spawning naturally around it.
 * - Dread Lamp: prevents passive mobs from spawning naturally around it.
 * - Feral Flare Lantern: places invisible lights in dark places around it.
 * - Frozen Pearl: removes invisible lights near the player.
 */

import {
  ActionResult,
  Block,
  BlockEntity,
  Button,
  commands,
  creative,
  dimensions,
  DisplayList,
  events,
  Item,
  ModScreen,
  net,
  recipes,
  registries,
  ui,
  world,
} from "mcpe";

const MEGA_TORCH = "torchmaster:megatorch";
const DREAD_LAMP = "torchmaster:dreadlamp";
const FERAL_FLARE_LANTERN = "torchmaster:feral_flare_lantern";
const FROZEN_PEARL = "torchmaster:frozen_pearl";

/**
 * The block a Feral Flare Lantern places as a light. It is an air block that
 * gives light: invisible, without collision, and replaced by any block placed
 * into it.
 */
const INVISIBLE_LIGHT = "torchmaster:invisible_light";
const AIR = "minecraft:air";

/** Default configuration, written to the mod's config file on first start. */
const DEFAULT_CONFIG = {
  megaTorch: {
    /** Protected distance from the torch, in blocks, on every axis. */
    radius: 64,
    /** Spawn categories that are blocked. "monster" covers hostile mobs, "pillager" covers patrols. */
    categories: ["monster", "pillager"],
    /** Entity ids that are always blocked, whatever their category. */
    alsoBlock: [],
    /** Entity ids that are never blocked, whatever their category. */
    neverBlock: [],
  },
  dreadLamp: {
    radius: 64,
    categories: ["animal", "water_animal", "ambient", "cat"],
    alsoBlock: [],
    neverBlock: [],
  },
  feralFlareLantern: {
    /** Lights are placed up to this many blocks away from the lantern, on every axis. */
    radius: 16,
    /** The lantern tries to place one light every this many game ticks. */
    tickRate: 5,
    /** A light is placed only where the block light is below this level. */
    minLightLevel: 10,
    /** Most lights a single lantern places. */
    maxLights: 255,
  },
};

/** Upper bounds, the same as in the original mod where it has them. */
const MAX_BLOCKING_RADIUS = 8192;
const MAX_LANTERN_RADIUS = 127;
const MAX_LANTERN_LIGHTS = 32767;
const MAX_TICK_RATE = 1200;

/** The settings in effect, set by {@link applySettings} when the mod starts. */
const settings = {};

function integerInRange(value, min, max, fallback) {
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  return value.filter((entry) => typeof entry === "string" && entry !== "");
}

function objectOrEmpty(value) {
  return value !== null && typeof value === "object" ? value : {};
}

function blockingSettings(config, defaults) {
  const given = objectOrEmpty(config);
  return {
    radius: integerInRange(given.radius, 0, MAX_BLOCKING_RADIUS, defaults.radius),
    categories: stringList(given.categories, defaults.categories),
    alsoBlock: stringList(given.alsoBlock, defaults.alsoBlock),
    neverBlock: stringList(given.neverBlock, defaults.neverBlock),
  };
}

function lanternSettings(config, defaults) {
  const given = objectOrEmpty(config);
  return {
    radius: integerInRange(given.radius, 1, MAX_LANTERN_RADIUS, defaults.radius),
    tickRate: integerInRange(given.tickRate, 1, MAX_TICK_RATE, defaults.tickRate),
    minLightLevel: integerInRange(given.minLightLevel, 0, 15, defaults.minLightLevel),
    maxLights: integerInRange(given.maxLights, 0, MAX_LANTERN_LIGHTS, defaults.maxLights),
  };
}

/**
 * Validates a configuration object and stores it in {@link settings}.
 * Invalid values fall back to their defaults.
 */
function applySettings(config) {
  settings.megaTorch = blockingSettings(config.megaTorch, DEFAULT_CONFIG.megaTorch);
  settings.dreadLamp = blockingSettings(config.dreadLamp, DEFAULT_CONFIG.dreadLamp);
  settings.feralFlareLantern = lanternSettings(
    config.feralFlareLantern,
    DEFAULT_CONFIG.feralFlareLantern,
  );
}

/**
 * The two blocks that prevent spawns. `saveKey` names their saved positions in
 * the world's mod state, `settingsKey` their entry in {@link settings}, and
 * `flameAt` where their flame and smoke appear, in pixels of the block.
 */
const SPAWN_BLOCKERS = [
  {
    blockId: MEGA_TORCH,
    name: "Mega Torch",
    saveKey: "torches",
    settingsKey: "megaTorch",
    flameAt: [8, 16, 8],
  },
  {
    blockId: DREAD_LAMP,
    name: "Dread Lamp",
    saveKey: "dreadlamps",
    settingsKey: "dreadLamp",
    flameAt: [8, 4.8, 8],
  },
];

/**
 * Positions of the placed blocks of each spawn blocker, saved with the world
 * and grouped by dimension: save key -> Map of dimension id ("minecraft:overworld") to an
 * array of [x, y, z]. A save key is loaded on first use in a world.
 */
const positionsBySaveKey = new Map();

/** Natural spawns prevented since the world was opened. Reported by /torchmaster. */
let blockedSpawnCount = 0;

const isAt = (entry, pos) => entry[0] === pos.x && entry[1] === pos.y && entry[2] === pos.z;

function isPositionEntry(entry) {
  return Array.isArray(entry) && entry.length === 3;
}

function loadedPositions(blocker) {
  const loaded = positionsBySaveKey.get(blocker.saveKey);
  if (loaded !== undefined) return loaded;

  const byDimension = new Map();
  const saved = world.state(blocker.saveKey);
  if (saved !== null && typeof saved === "object") {
    for (const dimension of Object.keys(saved)) {
      const entries = Array.isArray(saved[dimension])
        ? saved[dimension].filter(isPositionEntry)
        : [];
      if (entries.length > 0) byDimension.set(dimension, entries);
    }
  }
  positionsBySaveKey.set(blocker.saveKey, byDimension);
  return byDimension;
}

function savePositions(blocker) {
  world.state(blocker.saveKey, Object.fromEntries(loadedPositions(blocker)));
}

/**
 * The key of a dimension's positions. Torchmaster 1.0.0 saved them under the
 * dimension's number in the world (0 for the Overworld); such an entry moves to
 * the dimension's id the first time that dimension is looked up.
 */
function dimensionKey(blocker, dimension) {
  const key = String(dimension);
  const byDimension = loadedPositions(blocker);
  if (byDimension.has(key)) return key;
  const number = dimensions.id(dimension);
  const oldKey = number === null ? null : String(number);
  if (oldKey !== null && byDimension.has(oldKey)) {
    byDimension.set(key, byDimension.get(oldKey));
    byDimension.delete(oldKey);
    savePositions(blocker);
  }
  return key;
}

function addPosition(blocker, dimension, pos) {
  const key = dimensionKey(blocker, dimension);
  const entries = loadedPositions(blocker).get(key) ?? [];
  if (entries.some((entry) => isAt(entry, pos))) return;

  entries.push([pos.x, pos.y, pos.z]);
  loadedPositions(blocker).set(key, entries);
  savePositions(blocker);
}

function removePosition(blocker, dimension, pos) {
  const key = dimensionKey(blocker, dimension);
  const entries = loadedPositions(blocker).get(key);
  if (entries === undefined) return;

  const remaining = entries.filter((entry) => !isAt(entry, pos));
  if (remaining.length === entries.length) return;

  if (remaining.length > 0) {
    loadedPositions(blocker).set(key, remaining);
  } else {
    loadedPositions(blocker).delete(key);
  }
  savePositions(blocker);
}

function forgetWorld() {
  positionsBySaveKey.clear();
  blockedSpawnCount = 0;
}

/** Positions of a spawn blocker's blocks in a dimension, as `{x, y, z}` objects. */
function positionsIn(blocker, dimension) {
  const entries = loadedPositions(blocker).get(dimensionKey(blocker, dimension)) ?? [];
  return entries.map(([x, y, z]) => ({ x, y, z }));
}

/**
 * Whether `pos` lies inside the cube protected by a block at `center`. As in
 * the original mod, the cube spans from `center - radius` to
 * `center + radius + 1` on each axis, so that it is centred on the block
 * rather than on its corner.
 */
function isInRange(center, pos, radius) {
  return (
    center.x - radius <= pos.x && pos.x <= center.x + radius + 1 &&
    center.y - radius <= pos.y && pos.y <= center.y + radius + 1 &&
    center.z - radius <= pos.z && pos.z <= center.z + radius + 1
  );
}

/** Whether a spawn blocker's settings cover an entity type in a spawn category. */
function isBlockedType(blocker, entityType, category) {
  const { categories, alsoBlock, neverBlock } = settings[blocker.settingsKey];
  if (neverBlock.includes(entityType)) return false;
  if (alsoBlock.includes(entityType)) return true;
  return category !== null && categories.includes(category);
}

/**
 * Whether one of a spawn blocker's blocks in `dimension` protects `pos`.
 *
 * A saved position whose block is no longer there is dropped from the list.
 * This covers blocks removed without a block event, such as by an external
 * editor.
 */
function isProtected(blocker, dimension, pos, blocks) {
  const radius = settings[blocker.settingsKey].radius;

  for (const center of positionsIn(blocker, dimension)) {
    if (!isInRange(center, pos, radius)) continue;

    const isGone = blocks.isLoaded(center) && blocks.getBlock(center).id !== blocker.blockId;
    if (isGone) {
      removePosition(blocker, dimension, center);
      continue;
    }
    return true;
  }
  return false;
}

/** Handler of `entitySpawn.allow`: returning false cancels the natural spawn. */
function onNaturalSpawn(event) {
  if (event.world === null) return;

  for (const blocker of SPAWN_BLOCKERS) {
    if (!isBlockedType(blocker, event.type, event.category)) continue;
    if (!isProtected(blocker, event.world.dimension, event.pos, event.world)) continue;

    blockedSpawnCount++;
    event.cancel();
    return;
  }
}

const PANEL_WIDTH = 240;
const PANEL_HEIGHT = 110;
const PANEL_PADDING = 10;
const BUTTON_HEIGHT = 20;

/** The rectangle of a screen's centred panel. */
function centredPanel(screen) {
  return {
    x: Math.floor((screen.width - PANEL_WIDTH) / 2),
    y: Math.floor((screen.height - PANEL_HEIGHT) / 2),
    width: PANEL_WIDTH,
    height: PANEL_HEIGHT,
  };
}

/** Adds the "Done" button at the bottom of a panel. */
function addDoneButton(screen, panel) {
  screen.addWidget(
    new Button(
      panel.x + PANEL_PADDING,
      panel.y + panel.height - BUTTON_HEIGHT - 8,
      panel.width - 2 * PANEL_PADDING,
      BUTTON_HEIGHT,
      "Done",
      () => screen.close(),
    ),
  );
}

/** Draws a panel's background, border and title. */
function drawPanel(g, panel, title) {
  const { x, y, width, height } = panel;
  g.fill(x, y, width, height, 0x1e1e1e, 0.9);
  g.outline(x, y, width, height, 0x8b8b8b);
  g.text(x + PANEL_PADDING, y + 8, title, 0xffffff);
}

/** Id of the range screen and name of the channel that tells clients a torch or lamp is gone. */
const RANGE_SCREEN = "torchmaster:range_display";
const RANGE_REMOVED_CHANNEL = "range_removed";

/** Colours the range display cycles through, as in the original mod. */
const RANGE_COLORS = [
  0xe53935,
  0xffa020,
  0xf4d03f,
  0xa0ff20,
  0x43a047,
  0x20ffa0,
  0x1e88e5,
  0x3f51b5,
  0xa020ff,
  0xd81b60,
  0xf06292,
  0x9c27b0,
];

/** Block whose texture the range display is drawn with; its faces are tinted. */
const RANGE_TEXTURE = "minecraft:white_concrete";
const RANGE_FACE_ALPHA = 0.35;
const RANGE_EDGE_THICKNESS = 0.08;

/** Range displays turned on in this game, by overlay id: `{ colorIndex }`. Client side. */
const shownRanges = new Map();

// An overlay id is "torchmaster:<name>" with one colon, so a mod dimension's colon becomes a dot.
const rangeOverlayId = (dimension, pos) =>
  `torchmaster:range_${String(dimension).replace(":", ".")}_${pos.x}_${pos.y}_${pos.z}`;

/**
 * Builds the display of a protected cube: see-through faces and solid edges.
 * Coordinates are relative to the block's corner.
 */
function buildRangeDisplay(radius, color) {
  const low = -radius;
  const high = radius + 1;
  const half = RANGE_EDGE_THICKNESS / 2;
  const list = new DisplayList();

  list.box({ x: low, y: low, z: low }, { x: high, y: high, z: high }, RANGE_TEXTURE, {
    tint: color,
    alpha: RANGE_FACE_ALPHA,
  });

  // The twelve edges: for each axis, four thin boxes along it at the cube's corners.
  for (const axis of ["x", "y", "z"]) {
    const [first, second] = ["x", "y", "z"].filter((other) => other !== axis);
    for (const a of [low, high]) {
      for (const b of [low, high]) {
        const min = { [axis]: low, [first]: a - half, [second]: b - half };
        const max = { [axis]: high, [first]: a + half, [second]: b + half };
        list.box(min, max, RANGE_TEXTURE, { tint: color });
      }
    }
  }
  return list;
}

function showRange(data, colorIndex) {
  const id = rangeOverlayId(data.dimension, data.pos);
  shownRanges.set(id, { colorIndex });
  ui.world.set(id, {
    origin: data.pos,
    dimension: data.dimension,
    list: buildRangeDisplay(data.radius, RANGE_COLORS[colorIndex]),
  });
}

function hideRange(id) {
  if (shownRanges.delete(id)) ui.world.remove(id);
}

/**
 * The screen of a Mega Torch or Dread Lamp: shows its range and turns the
 * display of the protected area on and off. Opened with
 * `{ name, pos, dimension, radius }`.
 */
class RangeDisplayScreen extends ModScreen {
  init() {
    super.init();
    this.overlayId = rangeOverlayId(this.data.dimension, this.data.pos);
    this.panel = centredPanel(this);

    const colorButtonWidth = 20;
    const buttonX = this.panel.x + PANEL_PADDING;
    const buttonY = this.panel.y + 44;
    const fullWidth = PANEL_WIDTH - 2 * PANEL_PADDING;
    this.toggleButton = this.addWidget(
      new Button(
        buttonX,
        buttonY,
        fullWidth - colorButtonWidth - 4,
        BUTTON_HEIGHT,
        "",
        () => this.toggle(),
      ),
    );
    this.colorButton = this.addWidget(
      new Button(
        buttonX + fullWidth - colorButtonWidth,
        buttonY,
        colorButtonWidth,
        BUTTON_HEIGHT,
        "",
        () => this.nextColor(),
      ),
    );
    addDoneButton(this, this.panel);
    this.refresh();
  }

  get shown() {
    return shownRanges.get(this.overlayId);
  }

  refresh() {
    this.toggleButton.label = this.shown ? "Turn range display off" : "Turn range display on";
    this.colorButton.visible = this.shown !== undefined;
  }

  toggle() {
    if (this.shown) {
      hideRange(this.overlayId);
    } else {
      showRange(this.data, 0);
    }
    this.refresh();
  }

  nextColor() {
    if (!this.shown) return;
    showRange(this.data, (this.shown.colorIndex + 1) % RANGE_COLORS.length);
  }

  render(g, mouseX, mouseY, delta) {
    const { x, y } = this.panel;
    drawPanel(g, this.panel, `${this.data.name} Range Display`);
    g.text(
      x + PANEL_PADDING,
      y + 24,
      `Effective range in each direction: ${this.data.radius} blocks`,
      0xa8a8a8,
    );
    super.render(g, mouseX, mouseY, delta);

    // The colour button shows the current colour.
    if (this.shown) {
      const button = this.colorButton;
      const color = RANGE_COLORS[this.shown.colorIndex];
      g.fill(button.x + 4, button.y + 4, button.width - 8, button.height - 8, color);
    }
  }
}

/** Creates the block class of a spawn blocker (the Mega Torch or the Dread Lamp). */
function createSpawnBlockerBlock(blocker) {
  return class extends Block {
    /** Called however the block appears: placed by a player, /setblock or a structure. */
    onPlaced(ctx) {
      super.onPlaced(ctx);
      addPosition(blocker, ctx.world.dimension, ctx.pos);
    }

    /** Called however the block goes away: broken, blown up or replaced. */
    onRemoved(ctx) {
      super.onRemoved(ctx);
      removePosition(blocker, ctx.world.dimension, ctx.pos);
      net.channel(RANGE_REMOVED_CHANNEL).sendToAll({
        id: rangeOverlayId(ctx.world.dimension, ctx.pos),
      });
    }

    /**
     * Tapping the block opens its range screen. A player whose game the screen
     * cannot be opened in (a guest of a LAN world) is told the range.
     */
    onUse(ctx) {
      if (ctx.player === null) return ActionResult.PASS;

      const radius = settings[blocker.settingsKey].radius;
      const screenData = {
        name: blocker.name,
        pos: ctx.pos,
        dimension: ctx.world.dimension,
        radius,
      };
      if (!ui.openFor(ctx.player, RANGE_SCREEN, screenData)) {
        ctx.player.actionbar(
          `${blocker.name}: effective range in each direction: ${radius} blocks`,
        );
      }
      return ActionResult.SUCCESS;
    }

    /** The smoke and flame of a torch. */
    getDisplayParticles() {
      return [{ like: "minecraft:torch", at: blocker.flameAt }];
    }

    getDrops() {
      return [{ item: blocker.blockId, count: 1 }];
    }
  };
}

/** Ticks a lantern waits before placing lights again after its mode was changed. */
const MODE_CHANGE_COOLDOWN_TICKS = 100;

/** A light is placed at most this many blocks above the highest block of its column. */
const MAX_HEIGHT_ABOVE_SURFACE = 4;

/** A random whole number from 0 up to, but not including, `bound`. */
function randomInt(bound) {
  return Math.floor(Math.random() * bound);
}

const centerOf = (pos) => ({ x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 });
const isSamePosition = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;

/**
 * The block entity of a Feral Flare Lantern. It places invisible lights at
 * random dark positions around the lantern and remembers them, so that they
 * can be removed together with the lantern.
 */
class FeralFlareLanternEntity extends BlockEntity {
  constructor(info) {
    super(info);

    /** Positions of the lights this lantern placed, as [x, y, z]. */
    this.lights = [];
    /** Ticks counted towards the next placement attempt. */
    this.ticks = 0;
    /** When true, lights are placed only where the lantern has a clear view. */
    this.useLineOfSight = false;

    // Not saved: restored to these values when the chunk is loaded again.
    this.cooldown = 0;
    this.nextLightToCheck = 0;
  }

  writeData() {
    return { lights: this.lights, ticks: this.ticks, useLineOfSight: this.useLineOfSight };
  }

  readData(data) {
    const saved = objectOrEmpty(data);
    this.lights = Array.isArray(saved.lights) ? saved.lights.filter(isPositionEntry) : [];
    this.ticks = Number.isInteger(saved.ticks) ? saved.ticks : 0;
    this.useLineOfSight = saved.useLineOfSight === true;
  }

  serverTick() {
    const dimension = this.world;
    if (dimension === null) return;

    this.forgetOneMissingLight(dimension);

    if (this.cooldown > 0) {
      this.cooldown--;
      if (this.cooldown > 0) return;
    }

    const { tickRate, maxLights } = settings.feralFlareLantern;
    if (++this.ticks < tickRate) return;
    this.ticks = 0;
    if (this.lights.length >= maxLights) return;

    this.tryToPlaceLight(dimension);
  }

  /**
   * Checks one remembered light per tick and forgets it when its block is no
   * longer a light, for example because a player built over it.
   */
  forgetOneMissingLight(dimension) {
    if (this.lights.length === 0) {
      this.nextLightToCheck = 0;
      return;
    }
    if (this.nextLightToCheck >= this.lights.length) this.nextLightToCheck = 0;

    const [x, y, z] = this.lights[this.nextLightToCheck];
    if (dimension.getBlock({ x, y, z }).id !== INVISIBLE_LIGHT) {
      this.lights.splice(this.nextLightToCheck, 1);
      this.markDirty();
    } else {
      this.nextLightToCheck = (this.nextLightToCheck + 1) % this.lights.length;
    }
  }

  /** Picks a random position around the lantern and places a light there if it is dark air. */
  tryToPlaceLight(dimension) {
    const { radius, minLightLevel } = settings.feralFlareLantern;
    const diameter = radius * 2;
    const target = {
      x: this.pos.x + radius - randomInt(diameter),
      y: this.pos.y + radius - randomInt(diameter),
      z: this.pos.z + radius - randomInt(diameter),
    };

    // Do not place lights high above the ground or outside the world.
    const highestAllowed = dimension.getTopY(target) + MAX_HEIGHT_ABOVE_SURFACE;
    target.y = Math.min(target.y, highestAllowed, dimension.maxY - 1);
    target.y = Math.max(target.y, dimension.minY);

    if (!dimension.isLoaded(target)) return;
    if (dimension.getBlock(target).id !== AIR) return;
    if (dimension.getBlockLight(target) >= minLightLevel) return;
    if (this.useLineOfSight && !this.canSee(dimension, target)) return;

    if (dimension.setBlock(target, INVISIBLE_LIGHT)) {
      this.lights.push([target.x, target.y, target.z]);
      this.markDirty();
    }
  }

  /** Whether nothing but the lantern itself lies between a position and the lantern. */
  canSee(dimension, target) {
    const hit = dimension.raycast(centerOf(target), centerOf(this.pos), { liquids: true });
    return hit === null || isSamePosition(hit.pos, this.pos);
  }

  /** Removes every light this lantern placed that is still there. */
  removeLights(dimension) {
    for (const [x, y, z] of this.lights) {
      const pos = { x, y, z };
      if (dimension.getBlock(pos).id === INVISIBLE_LIGHT) {
        dimension.setBlock(pos, AIR);
      }
    }
    this.lights = [];
    this.markDirty();
  }

  /** Switches between lighting every dark place and only those the lantern can see. */
  toggleLineOfSight(dimension) {
    this.useLineOfSight = !this.useLineOfSight;
    this.cooldown = MODE_CHANGE_COOLDOWN_TICKS;
    this.removeLights(dimension);
  }

  /** Takes the lights away with the lantern when it is broken, blown up or replaced. */
  onRemoved(reason) {
    if (reason === "removed" && this.world !== null) {
      this.removeLights(this.world);
    }
  }
}

/** The direction opposite to each block face. */
const OPPOSITE_FACE = {
  down: "up",
  up: "down",
  north: "south",
  south: "north",
  west: "east",
  east: "west",
};

/**
 * Rotation of the lantern model, in degrees about the x, y and z axes, for
 * each direction its stand can point to. The model is drawn with the stand
 * pointing down.
 */
const LANTERN_ROTATION = {
  down: [0, 0, 0],
  up: [180, 0, 0],
  north: [90, 0, 0],
  south: [270, 0, 0],
  west: [0, 0, 270],
  east: [0, 0, 90],
};

/** Id of the lantern's screen and name of the channel its button talks to the server on. */
/** Block faces in the order launcher 0.3 numbers them. */
const FACE_NAMES = ["down", "up", "north", "south", "west", "east"];

const LANTERN_SCREEN = "torchmaster:feral_flare_lantern";
const LANTERN_CHANNEL = "lantern_mode";

/** A player can change a lantern's mode from at most this many blocks away. */
const LANTERN_REACH = 8;

/** Texts of the two light placement modes, as in the original mod. */
const MODE_TEXT = {
  lineOfSight: {
    label: "Only light spaces the lantern can see.",
    description: "Lights will not be placed behind walls.",
  },
  everywhere: {
    label: "Light spaces even behind walls.",
    description: "The lantern does not need a clear view.",
  },
};

const modeText = (useLineOfSight) => useLineOfSight ? MODE_TEXT.lineOfSight : MODE_TEXT.everywhere;

/**
 * The screen of a Feral Flare Lantern: one button that switches between the
 * two light placement modes. Opened with `{ pos, useLineOfSight }`.
 */
class FeralFlareLanternScreen extends ModScreen {
  init() {
    super.init();
    openLanternScreen = this;
    this.useLineOfSight = this.data.useLineOfSight === true;
    this.panel = centredPanel(this);

    this.modeButton = this.addWidget(
      new Button(
        this.panel.x + PANEL_PADDING,
        this.panel.y + 34,
        PANEL_WIDTH - 2 * PANEL_PADDING,
        BUTTON_HEIGHT,
        "",
        () => this.switchMode(),
      ),
    );
    addDoneButton(this, this.panel);
    this.showMode();
  }

  showMode() {
    this.modeButton.label = modeText(this.useLineOfSight).label;
  }

  /** Asks the server to switch the mode. The server's answer updates the screen. */
  switchMode() {
    net.channel(LANTERN_CHANNEL).sendToServer({ pos: this.data.pos });
  }

  removed() {
    if (openLanternScreen === this) openLanternScreen = null;
    super.removed();
  }

  render(g, mouseX, mouseY, delta) {
    const { x, y } = this.panel;
    drawPanel(g, this.panel, "Feral Flare Lantern");
    g.text(x + PANEL_PADDING, y + 21, "Light placement", 0xa8a8a8);
    g.text(x + PANEL_PADDING, y + 60, modeText(this.useLineOfSight).description, 0xa8a8a8);
    super.render(g, mouseX, mouseY, delta);
  }
}

/** The lantern screen that is open on this client, or null. */
let openLanternScreen = null;

/** Server side: a player pressed the mode button of the lantern at `message.pos`. */
function onLanternModeRequest(message, ctx) {
  const player = ctx.player;
  const pos = objectOrEmpty(objectOrEmpty(message).pos);
  if (![pos.x, pos.y, pos.z].every(Number.isInteger)) return;

  const position = player.position;
  const isInReach = Math.abs(position.x - pos.x) <= LANTERN_REACH &&
    Math.abs(position.y - pos.y) <= LANTERN_REACH &&
    Math.abs(position.z - pos.z) <= LANTERN_REACH;
  if (!isInReach) return;

  const dimension = world.dimension(player.dimension);
  const lantern = dimension === null ? undefined : dimension.getBlockEntity(pos);
  if (!(lantern instanceof FeralFlareLanternEntity)) return;

  lantern.toggleLineOfSight(dimension);
  net.channel(LANTERN_CHANNEL).sendTo(player, { useLineOfSight: lantern.useLineOfSight });
}

/** Client side: the server switched the mode of the lantern whose screen is open. */
function onLanternModeChanged(message) {
  if (openLanternScreen === null) return;
  openLanternScreen.useLineOfSight = objectOrEmpty(message).useLineOfSight === true;
  openLanternScreen.showMode();
}

class FeralFlareLanternBlock extends Block {
  /** `facing` is the side the lantern is attached to, where its stand points. */
  static states = { facing: Block.facing() };

  /** Attaches the lantern to the block face the player placed it against. */
  getPlacementState(ctx) {
    const state = super.getPlacementState(ctx);
    // A face name ("up"); launcher 0.3 gives the face's number instead.
    const clickedFace = typeof ctx.face === "number" ? FACE_NAMES[ctx.face] : ctx.face;
    const attachedTo = OPPOSITE_FACE[clickedFace] ?? "down";
    return state.with("facing", attachedTo);
  }

  getModelRotation(state) {
    return LANTERN_ROTATION[state.get("facing")];
  }

  /**
   * Tapping the lantern opens its screen. A player whose game the screen cannot
   * be opened in (a guest of a LAN world) switches the mode directly and is told
   * the new mode.
   */
  onUse(ctx) {
    const lantern = ctx.blockEntity;
    if (ctx.player === null || !(lantern instanceof FeralFlareLanternEntity)) {
      return ActionResult.PASS;
    }

    const screenData = { pos: ctx.pos, useLineOfSight: lantern.useLineOfSight };
    if (!ui.openFor(ctx.player, LANTERN_SCREEN, screenData)) {
      lantern.toggleLineOfSight(ctx.world);
      ctx.player.actionbar(`Feral Flare Lantern: ${modeText(lantern.useLineOfSight).label}`);
    }
    return ActionResult.SUCCESS;
  }

  getDrops() {
    return [{ item: FERAL_FLARE_LANTERN, count: 1 }];
  }
}

/** The Frozen Pearl removes invisible lights up to this many blocks from the player, on every axis. */
const FROZEN_PEARL_REACH = 15;

/** Removes the invisible lights around a position. Returns how many were removed. */
function removeLightsAround(dimension, center) {
  const reach = FROZEN_PEARL_REACH;
  const corner = { x: center.x - reach, y: center.y - reach, z: center.z - reach };
  const oppositeCorner = { x: center.x + reach, y: center.y + reach, z: center.z + reach };

  // One bulk read instead of a call per block.
  const blocks = dimension.getBlocks(corner, oppositeCorner);
  const lightIndex = blocks.palette.findIndex((state) => state.id === INVISIBLE_LIGHT);
  if (lightIndex < 0) return 0;

  let removed = 0;
  const { origin, size } = blocks;
  for (let y = 0; y < size.y; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        if (blocks.indices[(y * size.z + z) * size.x + x] !== lightIndex) continue;

        dimension.setBlock({ x: origin.x + x, y: origin.y + y, z: origin.z + z }, AIR);
        removed++;
      }
    }
  }
  return removed;
}

class FrozenPearlItem extends Item {
  use(ctx) {
    return this.clearLights(ctx);
  }

  useOn(ctx) {
    return this.clearLights(ctx);
  }

  clearLights(ctx) {
    if (ctx.player === null || ctx.world === null) return ActionResult.PASS;

    const position = ctx.player.position;
    const center = {
      x: Math.floor(position.x),
      y: Math.floor(position.y),
      z: Math.floor(position.z),
    };
    const removed = removeLightsAround(ctx.world, center);

    world.playSound("random.fizz", position, {
      dimension: ctx.world.dimension,
      volume: 0.7,
      pitch: 0.6,
    });
    ctx.player.actionbar(`Frozen Pearl: removed ${removed} invisible lights`);
    return ActionResult.SUCCESS;
  }
}

/** /torchmaster: lists the Mega Torches and Dread Lamps in the player's dimension. */
function torchmasterCommand(ctx) {
  const player = ctx.source.player;
  if (player === null) {
    return ctx.fail("/torchmaster needs a player (it lists the lights of your dimension)");
  }

  const dimension = world.dimension(player.dimension);
  if (dimension === null) {
    return ctx.fail("your dimension is not loaded");
  }

  for (const blocker of SPAWN_BLOCKERS) {
    const positions = positionsIn(blocker, dimension.dimension);
    const radius = settings[blocker.settingsKey].radius;
    ctx.reply(`${blocker.name}: ${positions.length} here, radius ${radius}`);
    for (const pos of positions) {
      ctx.reply(`  ${pos.x} ${pos.y} ${pos.z}`);
    }
  }
  ctx.reply(`Spawns blocked since the world opened: ${blockedSpawnCount}`);
}

function registerBlocks() {
  const [megaTorch, dreadLamp] = SPAWN_BLOCKERS;

  registries.blocks.register("megatorch", new (createSpawnBlockerBlock(megaTorch))(), {
    name: "Mega Torch",
    hardness: 1,
    resistance: 1,
    luminance: 15,
    mapColor: "#e5e533",
    sounds: "wood",
    solid: false,
    shape: [6, 0, 6, 10, 16, 10],
    tags: ["minecraft:is_axe_item_destructible"],
    model: {
      geometry: "geometry.torchmaster.megatorch",
      textures: {
        "*": "textures/megatorch.png",
        top: "textures/megatorch_top.png",
      },
    },
  });

  registries.blocks.register("dreadlamp", new (createSpawnBlockerBlock(dreadLamp))(), {
    name: "Dread Lamp",
    hardness: 1,
    resistance: 1,
    luminance: 15,
    mapColor: "#191919",
    sounds: "wood",
    solid: false,
    shape: [1, 1, 1, 15, 15, 15],
    tags: ["minecraft:is_pickaxe_item_destructible"],
    model: {
      geometry: "geometry.torchmaster.dreadlamp",
      renderMethod: "alpha_test",
      textures: {
        "*": "minecraft:obsidian",
        glass: "minecraft:glass",
      },
    },
  });

  registries.blocks.register("invisible_light", new Block(), {
    name: "Invisible Light",
    like: "minecraft:air",
    invisible: true,
    luminance: 15,
    category: "none",
  });

  registries.blocks.register("feral_flare_lantern", new FeralFlareLanternBlock(), {
    name: "Feral Flare Lantern",
    hardness: 1,
    resistance: 1,
    luminance: 15,
    mapColor: "#e5e533",
    sounds: "lantern",
    solid: false,
    shape: [4, 0, 4, 12, 16, 12],
    tags: ["minecraft:is_pickaxe_item_destructible"],
    model: {
      geometry: "geometry.torchmaster.feral_flare_lantern",
      textures: { "*": "textures/feral_flare_lantern.png" },
    },
    blockEntity: FeralFlareLanternEntity,
  });
}

function registerRecipes() {
  recipes.shaped({
    id: "megatorch",
    pattern: [
      "TTT",
      "DLD",
      "GLG",
    ],
    key: {
      T: "minecraft:torch",
      D: "minecraft:diamond",
      G: "minecraft:gold_block",
      L: "#minecraft:logs",
    },
    result: MEGA_TORCH,
  });

  recipes.shaped({
    id: "dreadlamp",
    pattern: [
      "OOO",
      "PGP",
      "OBO",
    ],
    key: {
      O: "minecraft:obsidian",
      P: "minecraft:glass_pane",
      G: "minecraft:glowstone",
      B: "minecraft:black_dye",
    },
    result: DREAD_LAMP,
  });

  recipes.shaped({
    id: "feral_flare_lantern",
    pattern: [
      " I ",
      "GDG",
      " I ",
    ],
    key: {
      I: "minecraft:gold_ingot",
      G: "minecraft:glass",
      D: "minecraft:glowstone_dust",
    },
    result: FERAL_FLARE_LANTERN,
  });

  // The original accepts ice or packed ice.
  for (const ice of ["ice", "packed_ice"]) {
    recipes.shaped({
      id: `frozen_pearl_from_${ice}`,
      pattern: [
        " I ",
        "IEI",
        " I ",
      ],
      key: {
        I: `minecraft:${ice}`,
        E: "minecraft:ender_pearl",
      },
      result: FROZEN_PEARL,
    });
  }
}

export function onInitialize(mod) {
  applySettings(mod.config(DEFAULT_CONFIG));

  registerBlocks();
  registries.items.register("frozen_pearl", new FrozenPearlItem(), {
    name: "Frozen Pearl",
    icon: "textures/frozen_pearl.png",
    category: "items",
  });
  registerRecipes();

  const creativeGroup = creative.group("torchmaster", {
    category: "items",
    icon: MEGA_TORCH,
    name: "Torchmaster",
  });
  creativeGroup.add(MEGA_TORCH, DREAD_LAMP, FERAL_FLARE_LANTERN, FROZEN_PEARL);

  ui.screens.register(RANGE_SCREEN, RangeDisplayScreen);
  net.channel(RANGE_REMOVED_CHANNEL).onClientReceive((message) =>
    hideRange(objectOrEmpty(message).id)
  );

  ui.screens.register(LANTERN_SCREEN, FeralFlareLanternScreen);
  const lanternChannel = net.channel(LANTERN_CHANNEL);
  lanternChannel.onServerReceive(onLanternModeRequest);
  lanternChannel.onClientReceive(onLanternModeChanged);

  events.on("entitySpawn.allow", onNaturalSpawn);
  events.on("worldLoad", forgetWorld);
  events.on("worldUnload", forgetWorld);

  commands.register({
    name: "torchmaster",
    description: "Lists the Mega Torches and Dread Lamps of your dimension",
    handler: torchmasterCommand,
  });
}
