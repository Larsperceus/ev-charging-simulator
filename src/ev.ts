export type EvOptions = {
  /** Usable battery capacity. Default 60. */
  batteryKwh?: number;
  /** State of charge on arrival, in percent. Default 20. */
  soc?: number;
  /** The car stops charging at this percentage. Default 100. */
  targetSoc?: number;
  /** The most the car can take, regardless of what the charger offers. Default 11. */
  maxKw?: number;
  /** Phases the on-board charger uses. Default 3. */
  phases?: 1 | 3;
};

const TAPER_FROM_SOC = 80;
const TAPER_AT_FULL = 0.1;

function requirePercentage(name: string, value: number): void {
  if (!(value >= 0 && value <= 100)) throw new RangeError(`${name} must be between 0 and 100`);
}

export class Ev {
  public readonly phases: 1 | 3;
  /** Set once a session with this car has ended while it is still plugged in. */
  public sessionEnded = false;

  private readonly capacityWh: number;
  private readonly targetWh: number;
  private readonly maxWatts: number;
  private storedWh: number;

  constructor({ batteryKwh = 60, soc = 20, targetSoc = 100, maxKw = 11, phases = 3 }: EvOptions = {}) {
    if (!(batteryKwh > 0 && Number.isFinite(batteryKwh))) throw new RangeError('batteryKwh must be greater than 0');
    if (!(maxKw > 0 && Number.isFinite(maxKw))) throw new RangeError('maxKw must be greater than 0');
    if (phases !== 1 && phases !== 3) throw new RangeError('phases must be 1 or 3');
    requirePercentage('soc', soc);
    requirePercentage('targetSoc', targetSoc);

    this.phases = phases;
    this.capacityWh = batteryKwh * 1000;
    this.targetWh = this.capacityWh * (targetSoc / 100);
    this.maxWatts = maxKw * 1000;
    this.storedWh = this.capacityWh * (soc / 100);
  }

  public get soc(): number {
    return (this.storedWh / this.capacityWh) * 100;
  }

  public set soc(percent: number) {
    requirePercentage('soc', percent);
    this.storedWh = this.capacityWh * (percent / 100);
  }

  public get isFull(): boolean {
    return this.storedWh >= this.targetWh;
  }

  public get isEmpty(): boolean {
    return this.storedWh <= 0;
  }

  public get remainingWh(): number {
    return this.storedWh;
  }

  public get missingWh(): number {
    return Math.max(0, this.targetWh - this.storedWh);
  }

  /** Full power up to 80%, then falling linearly to 10% of it at 100%. */
  public get acceptedWatts(): number {
    if (this.isFull) return 0;
    const beyond = Math.max(0, this.soc - TAPER_FROM_SOC) / (100 - TAPER_FROM_SOC);
    return this.maxWatts * (1 - beyond * (1 - TAPER_AT_FULL));
  }

  public remove(wh: number): void {
    this.storedWh = this.storedWh - wh < 1e-6 ? 0 : this.storedWh - wh;
  }

  public add(wh: number): void {
    // Land exactly on the target instead of just next to it by rounding
    this.storedWh = this.missingWh - wh < 1e-6 ? this.targetWh : this.storedWh + wh;
  }
}
