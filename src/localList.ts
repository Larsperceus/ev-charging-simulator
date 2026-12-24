export type IdTagInfo = {
  status: 'Accepted' | 'Blocked' | 'Expired' | 'Invalid' | 'ConcurrentTx';
  expiryDate?: string;
  parentIdTag?: string;
};
export type LocalListEntry = { idTag: string; idTagInfo?: IdTagInfo };
export type SendLocalList = { listVersion: number; updateType: 'Full' | 'Differential'; localAuthorizationList?: LocalListEntry[] };

export const LOCAL_LIST_MAX = 10_000;
export const SEND_LOCAL_LIST_MAX = 1_000;

/** The cards the CSMS sent in advance, so the charger can decide by itself. OCPP does not distinguish upper and lower case. */
export class LocalList {
  private entries = new Map<string, { idTag: string; idTagInfo: IdTagInfo }>();
  private lastVersion = 0;

  /** 0 means an empty list. */
  public get version(): number {
    return this.entries.size === 0 ? 0 : this.lastVersion;
  }

  public list(): Array<{ idTag: string; idTagInfo: IdTagInfo }> {
    return [...this.entries.values()].map(({ idTag, idTagInfo }) => ({ idTag, idTagInfo: { ...idTagInfo } }));
  }

  public update({ listVersion, updateType, localAuthorizationList = [] }: SendLocalList): 'Accepted' | 'Failed' | 'VersionMismatch' {
    if (updateType === 'Differential' && listVersion <= this.version) return 'VersionMismatch';
    if (listVersion < 1 || localAuthorizationList.length > SEND_LOCAL_LIST_MAX) return 'Failed';
    // On a copy, so that a failure changes nothing
    const entries = new Map(updateType === 'Full' ? [] : this.entries);
    for (const { idTag, idTagInfo } of localAuthorizationList) {
      if (idTagInfo) entries.set(idTag.toLowerCase(), { idTag, idTagInfo });
      else if (updateType === 'Full') return 'Failed';
      else entries.delete(idTag.toLowerCase());
    }
    if (entries.size > LOCAL_LIST_MAX) return 'Failed';
    this.entries = entries;
    this.lastVersion = listVersion;
    return 'Accepted';
  }

  public parentOf(idTag: string): string | undefined {
    return this.entries.get(idTag.toLowerCase())?.idTagInfo.parentIdTag;
  }

  /** Whether the card may charge at that moment, or undefined when it is not on the list. */
  public allows(idTag: string, at: Date): boolean | undefined {
    const info = this.entries.get(idTag.toLowerCase())?.idTagInfo;
    if (!info) return undefined;
    return ['Accepted', 'ConcurrentTx'].includes(info.status) && !(info.expiryDate && Date.parse(info.expiryDate) <= at.getTime());
  }
}
