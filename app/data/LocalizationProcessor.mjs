import { storage } from '../common/storage/index.mjs';
import jsonpath from '../common/jsonpath.mjs';
import get from 'lodash/get.js';
import set from 'lodash/set.js';
import pLimit from 'p-limit';

const limit = pLimit(1);

function makeArray(value) {
  return Array.isArray(value) ? value : [value];
}

export class LocalizationProcessor {
  // Public storage key prefix
  outputDirectory = 'data/locale';

  constructor(locale, rulesets) {
    this.locale = locale;
    this.rulesets = rulesets;
  }

  get filename() {
    return `${this.outputDirectory}/${this.locale.code}.json`;
  }

  *rulesetIterations() {
    for (let ruleset of this.rulesets) {
      for (let node of makeArray(ruleset.nodes)) {
        for (let value of makeArray(ruleset.values)) {
          yield {
            key: ruleset.key,
            node,
            id: ruleset.id,
            value,
          };
        }
      }
    }
  }

  *dataIterations(data) {
    for (let ruleset of this.rulesetIterations()) {
      for (let node of jsonpath.query(data, ruleset.node)) {
        if (!node) continue;

        let id = get(node, ruleset.id);

        yield {
          ruleset,
          node,
          id,
          value: get(node, ruleset.value),
          path: `${ruleset.key}.${id}.${ruleset.value}`,
        };
      }
    }
  }

  /**
   * @param {object} data
   * @returns {Promise<boolean>} Whether the locale file changed (it is only written if so)
   */
  async updateLocalizations(data) {
    // We're reading, modifying, and writing back to the same file,
    // so we have to make sure the whole operation is atomic.
    return limit(() => this._updateLocalizations(data));
  }

  async _updateLocalizations(data) {
    let localizations = await this.readData();
    let before = JSON.stringify(localizations);

    for (let { path, value } of this.dataIterations(data)) {
      set(localizations, path, value);
    }

    // The edge caches data/ until the updater purges it, and it purges only when a run
    // reports a change, so a changed locale file must be reported.
    if (JSON.stringify(localizations) === before) {
      return false;
    }

    await this.writeData(localizations);

    return true;
  }

  async hasMissingLocalizations(data) {
    let localizations = await this.readData();

    for (let { path } of this.dataIterations(data)) {
      if (get(localizations, path) === undefined) {
        return true;
      }
    }

    return false;
  }

  async writeData(data) {
    // If we're running in debug mode, format the JSON output so it's easier to read
    let debug = !!process.env.DEBUG;
    let space = debug ? 2 : undefined;

    data = JSON.stringify(data, undefined, space);

    await storage().public.writeText(this.filename, data);
  }

  async readData() {
    try {
      // Missing files (null) start out empty
      return await storage().public.readJson(this.filename) || {};
    } catch (e) {
      console.warn(`Failed to read localization file ${this.filename}:`, e.message);
    }

    return {};
  }
}
