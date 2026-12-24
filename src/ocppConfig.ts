import { LOCAL_LIST_MAX, SEND_LOCAL_LIST_MAX } from './localList.js';

export const defaultConfiguration = [
  // ── Core Profile ──────────────────────────────────────────────────
  { key: 'HeartbeatInterval', readonly: false, value: '30' },
  { key: 'MeterValuesSampledData', readonly: false, value: 'Energy.Active.Import.Register' },
  { key: 'MeterValuesSampledDataMaxLength', readonly: true, value: '8' },
  { key: 'StopTxnSampledData', readonly: false, value: '' },
  { key: 'StopTxnSampledDataMaxLength', readonly: true, value: '8' },
  { key: 'MeterValueSampleInterval', readonly: false, value: '5' },
  { key: 'NumberOfConnectors', readonly: true, value: '1' },
  { key: 'ClockAlignedDataInterval', readonly: false, value: '0' },
  { key: 'StopTxnAlignedData', readonly: false, value: '' },
  { key: 'StopTxnAlignedDataMaxLength', readonly: true, value: '8' },
  { key: 'MeterValuesAlignedDataMaxLength', readonly: true, value: '8' },
  { key: 'ConnectorPhaseRotation', readonly: false, value: '' }, // follows from the connectors and their phases
  { key: 'ConnectionTimeOut', readonly: false, value: '60' },
  { key: 'GetConfigurationMaxKeys', readonly: true, value: '100' },
  { key: 'ResetRetries', readonly: false, value: '3' },
  { key: 'StopTransactionOnEVSideDisconnect', readonly: false, value: 'true' },
  { key: 'StopTransactionOnInvalidId', readonly: false, value: 'true' },
  { key: 'UnlockConnectorOnEVSideDisconnect', readonly: false, value: 'true' },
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

  // ── Reservation Profile ───────────────────────────────────────────
  { key: 'ReserveConnectorZeroSupported', readonly: true, value: 'false' },

  // ── Smart Charging Profile ────────────────────────────────────────
  { key: 'ChargeProfileMaxStackLevel', readonly: true, value: '10' },
  { key: 'ChargingScheduleAllowedChargingRateUnit', readonly: true, value: 'Current,Power' },
  { key: 'ChargingScheduleMaxPeriods', readonly: true, value: '48' },
  { key: 'MaxChargingProfilesInstalled', readonly: true, value: '20' },

  // ── Alfen-specific ────────────────────────────────────────────────
  { key: 'PW-SetChargerPassword', readonly: false, value: '' },
  { key: 'WebSocketPingInterval', readonly: false, value: '30' },
  { key: 'AllowOfflineTxForUnknownId', readonly: false, value: 'false' },
  { key: 'MeterValuesAlignedData', readonly: false, value: 'Energy.Active.Import.Register' },
];
