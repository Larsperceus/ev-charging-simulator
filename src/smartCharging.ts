export type ChargingRateUnit = 'W' | 'A';
export type ChargingProfilePurpose = 'ChargePointMaxProfile' | 'TxDefaultProfile' | 'TxProfile';

export type ChargingSchedulePeriod = {
  /** Seconds from the start of the schedule. */
  startPeriod: number;
  /** In amps per phase, or in watts for all phases together. */
  limit: number;
  /** Default 3. */
  numberPhases?: number;
};

export type ChargingSchedule = {
  duration?: number;
  startSchedule?: string;
  chargingRateUnit: ChargingRateUnit;
  chargingSchedulePeriod: ChargingSchedulePeriod[];
  minChargingRate?: number;
};

export type ChargingProfile = {
  chargingProfileId: number;
  transactionId?: number;
  stackLevel: number;
  chargingProfilePurpose: ChargingProfilePurpose;
  chargingProfileKind: 'Absolute' | 'Recurring' | 'Relative';
  recurrencyKind?: 'Daily' | 'Weekly';
  validFrom?: string;
  validTo?: string;
  chargingSchedule: ChargingSchedule;
};

/** connectorId 0 is the station: its maximum, or the default for all connectors. */
export type InstalledChargingProfile = { connectorId: number; profile: ChargingProfile };

export type ChargingProfileFilter = {
  id?: number;
  connectorId?: number;
  chargingProfilePurpose?: ChargingProfilePurpose;
  stackLevel?: number;
};

export type ChargingLimit = { unit: ChargingRateUnit; limit: number; phases: number };

type Lookup = { limit?: ChargingLimit; /** When the outcome may be different; Infinity for never. */ changesAt: number };
type Installed = InstalledChargingProfile & { installedAt: number };

const CYCLE_MS = { Daily: 86_400_000, Weekly: 7 * 86_400_000 };

/** The limit one profile sets at a moment. `startedAt` is when charging began, for schedules without a start of their own. */
function limitOf(profile: ChargingProfile, at: number, startedAt: number): Lookup {
  const { chargingSchedule: schedule, chargingProfileKind: kind, recurrencyKind } = profile;
  const validFrom = profile.validFrom ? Date.parse(profile.validFrom) : -Infinity;
  const validTo = profile.validTo ? Date.parse(profile.validTo) : Infinity;
  if (at >= validTo) return { changesAt: Infinity };
  if (at < validFrom) return { changesAt: validFrom };

  const until = (moment: number) => Math.min(moment, validTo);
  let start = kind !== 'Relative' && schedule.startSchedule ? Date.parse(schedule.startSchedule) : startedAt;
  if (at < start) return { changesAt: until(start) };

  let end = start + (schedule.duration ?? Infinity) * 1000;
  let restart = Infinity;
  if (kind === 'Recurring' && recurrencyKind) {
    const cycle = CYCLE_MS[recurrencyKind];
    start += Math.floor((at - start) / cycle) * cycle;
    restart = start + cycle;
    end = Math.min(start + (schedule.duration ?? Infinity) * 1000, restart);
  }
  if (at >= end) return { changesAt: until(restart) };

  const periods = schedule.chargingSchedulePeriod;
  const next = periods.findIndex(period => start + period.startPeriod * 1000 > at);
  const current = periods[next === -1 ? periods.length - 1 : next - 1];
  return {
    limit: { unit: schedule.chargingRateUnit, limit: current.limit, phases: current.numberPhases ?? 3 },
    changesAt: until(Math.min(end, next === -1 ? Infinity : start + periods[next].startPeriod * 1000)),
  };
}

function isDate(value: string | undefined): boolean {
  return value === undefined || !Number.isNaN(Date.parse(value));
}

/** Checks what a JSON schema cannot: whether the parts of a profile make sense together. */
export function isValidProfile(profile: ChargingProfile): boolean {
  const { chargingSchedule: schedule, chargingProfileKind: kind, chargingProfilePurpose: purpose } = profile;
  const periods = schedule.chargingSchedulePeriod;
  return periods[0]?.startPeriod === 0
    && periods.every((period, i) => i === 0 || period.startPeriod > periods[i - 1].startPeriod)
    && [profile.validFrom, profile.validTo, schedule.startSchedule].every(isDate)
    && (kind !== 'Recurring' || (profile.recurrencyKind !== undefined && schedule.startSchedule !== undefined))
    // The station as a whole has no start of charging to be relative to
    && !(kind === 'Relative' && purpose === 'ChargePointMaxProfile');
}

/** The charging profiles set by the CSMS, and the limits that follow from them. */
export class ChargingProfiles {
  private installed: Installed[] = [];

  public list(): InstalledChargingProfile[] {
    return this.installed.map(({ connectorId, profile }) => structuredClone({ connectorId, profile }));
  }

  /** Replaces the profile with the same id, or with the same purpose and stack level. Returns false if there is no room. */
  public install(connectorId: number, profile: ChargingProfile, at: number, maxInstalled = Infinity): boolean {
    const others = this.installed.filter(other =>
      other.profile.chargingProfileId !== profile.chargingProfileId
      && !(other.connectorId === connectorId
        && other.profile.chargingProfilePurpose === profile.chargingProfilePurpose
        && other.profile.stackLevel === profile.stackLevel));
    if (others.length >= maxInstalled) return false;
    this.installed = [...others, { connectorId, profile: structuredClone(profile), installedAt: at }];
    return true;
  }

  /** Removes what matches all given criteria; an id is enough by itself. Returns whether anything matched. */
  public clear({ id, connectorId, chargingProfilePurpose, stackLevel }: ChargingProfileFilter): boolean {
    const before = this.installed.length;
    this.installed = this.installed.filter(({ connectorId: on, profile }) => {
      if (id !== undefined) return profile.chargingProfileId !== id;
      return !((connectorId === undefined || on === connectorId)
        && (chargingProfilePurpose === undefined || profile.chargingProfilePurpose === chargingProfilePurpose)
        && (stackLevel === undefined || profile.stackLevel === stackLevel));
    });
    return this.installed.length < before;
  }

  /** A TxProfile only lives as long as its transaction. */
  public endTransaction(connectorId: number): void {
    this.clear({ connectorId, chargingProfilePurpose: 'TxProfile' });
  }

  /** The maximum of the station as a whole. */
  public stationLimit(at: number): Lookup {
    return this.leading(this.select('ChargePointMaxProfile', 0), at);
  }

  /** The limit of one connector: its TxProfile, else its own default, else the default for all connectors. */
  public connectorLimit(connectorId: number, at: number, startedAt = at): Lookup {
    let changesAt = Infinity;
    for (const candidates of [
      this.select('TxProfile', connectorId),
      this.select('TxDefaultProfile', connectorId),
      this.select('TxDefaultProfile', 0),
    ]) {
      const found = this.leading(candidates, at, startedAt);
      changesAt = Math.min(changesAt, found.changesAt);
      if (found.limit) return { limit: found.limit, changesAt };
    }
    return { changesAt };
  }

  private select(purpose: ChargingProfilePurpose, connectorId: number): Installed[] {
    return this.installed.filter(entry =>
      entry.connectorId === connectorId && entry.profile.chargingProfilePurpose === purpose);
  }

  /** The highest stack level wins, but only while its schedule covers this moment. */
  private leading(candidates: Installed[], at: number, startedAt?: number): Lookup {
    let changesAt = Infinity;
    for (const { profile, installedAt } of [...candidates].sort((a, b) => b.profile.stackLevel - a.profile.stackLevel)) {
      const found = limitOf(profile, at, startedAt ?? installedAt);
      changesAt = Math.min(changesAt, found.changesAt);
      if (found.limit) return { limit: found.limit, changesAt };
    }
    return { changesAt };
  }
}
