import { LOCAL_LIST_MAX, SEND_LOCAL_LIST_MAX } from './localList.js';

/** Meter values in the transactionData of a StopTransaction. */
export const MAX_STOP_SAMPLES = 1_000;

export const TRANSFER_PROTOCOLS = ['HTTP', 'HTTPS', 'FTP', 'FTPS'];

export const defaultConfiguration = [
  // ── Core Profile ──────────────────────────────────────────────────
  { key: 'HeartbeatInterval', readonly: false, value: '30' },
  { key: 'MeterValuesSampledData', readonly: false, value: 'Energy.Active.Import.Register' },
  { key: 'MeterValuesSampledDataMaxLength', readonly: true, value: '22' },
  { key: 'StopTxnSampledData', readonly: false, value: '' },
  { key: 'StopTxnSampledDataMaxLength', readonly: true, value: '22' },
  { key: 'MeterValueSampleInterval', readonly: false, value: '5' },
  { key: 'NumberOfConnectors', readonly: true, value: '1' },
  { key: 'ClockAlignedDataInterval', readonly: false, value: '0' },
  { key: 'StopTxnAlignedData', readonly: false, value: '' },
  { key: 'StopTxnAlignedDataMaxLength', readonly: true, value: '22' },
  { key: 'MeterValuesAlignedDataMaxLength', readonly: true, value: '22' },
  { key: 'ConnectorPhaseRotation', readonly: false, value: '' }, // follows from the connectors and their phases
  { key: 'ConnectorPhaseRotationMaxLength', readonly: true, value: '2' }, // follows from the connectors
  { key: 'ConnectionTimeOut', readonly: false, value: '60' },
  { key: 'GetConfigurationMaxKeys', readonly: true, value: '100' },
  { key: 'ResetRetries', readonly: false, value: '3' },
  { key: 'StopTransactionOnEVSideDisconnect', readonly: false, value: 'true' },
  { key: 'StopTransactionOnInvalidId', readonly: false, value: 'true' },
  { key: 'MaxEnergyOnInvalidId', readonly: false, value: '0' },
  { key: 'MinimumStatusDuration', readonly: false, value: '0' },
  { key: 'LightIntensity', readonly: false, value: '100' }, // there is no light, but the CSMS can set it
  { key: 'BlinkRepeat', readonly: false, value: '3' },
  { key: 'UnlockConnectorOnEVSideDisconnect', readonly: false, value: 'true' },
  { key: 'MessageTimeout', readonly: false, value: '15' },
  { key: 'StopTransactionMaxMeterValues', readonly: true, value: String(MAX_STOP_SAMPLES) },
  { key: 'TransactionMessageAttempts', readonly: false, value: '3' },
  { key: 'TransactionMessageRetryInterval', readonly: false, value: '30' },

  // ── Local Authorization ───────────────────────────────────────────
  { key: 'AuthorizationCacheEnabled', readonly: false, value: 'true' },
  { key: 'AuthorizeRemoteTxRequests', readonly: false, value: 'true' },
  { key: 'LocalAuthorizeOffline', readonly: false, value: 'true' },
  { key: 'LocalPreAuthorize', readonly: false, value: 'false' },
  { key: 'LocalAuthListEnabled', readonly: false, value: 'true' },
  { key: 'LocalAuthListMaxLength', readonly: true, value: String(LOCAL_LIST_MAX) },
  { key: 'SendLocalListMaxLength', readonly: true, value: String(SEND_LOCAL_LIST_MAX) },

  // ── Supported feature profiles ────────────────────────────────────
  { key: 'SupportedFeatureProfiles', readonly: true, value: 'Core,FirmwareManagement,LocalAuthListManagement,RemoteTrigger,Reservation,SmartCharging' },

  { key: 'SupportedFeatureProfilesMaxLength', readonly: true, value: '6' },

  // ── Reservation Profile ───────────────────────────────────────────
  { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'true' },

  // ── Smart Charging Profile ────────────────────────────────────────
  { key: 'ChargeProfileMaxStackLevel', readonly: true, value: '10' },
  { key: 'ChargingScheduleAllowedChargingRateUnit', readonly: true, value: 'Current,Power' },
  { key: 'ChargingScheduleMaxPeriods', readonly: true, value: '48' },
  { key: 'ConnectorSwitch3to1PhaseSupported', readonly: true, value: 'true' },
  { key: 'MaxChargingProfilesInstalled', readonly: true, value: '20' },

  // ── Alfen-specific ────────────────────────────────────────────────
  { key: 'PW-SetChargerPassword', readonly: false, value: '' },
  { key: 'SupportedFileTransferProtocols', readonly: true, value: TRANSFER_PROTOCOLS.join(',') },
  { key: 'WebSocketPingInterval', readonly: false, value: '30' },
  { key: 'AllowOfflineTxForUnknownId', readonly: false, value: 'false' },
  { key: 'MeterValuesAlignedData', readonly: false, value: 'Energy.Active.Import.Register' },
];
