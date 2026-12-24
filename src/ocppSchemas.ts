import AjvModule from 'ajv';
import { refusalOf, refuseRequest, type Refusal } from './ocppCompliance.js';
import type { JSONSchemaType, Options as AjvOptions, ValidateFunction } from 'ajv';

type AjvCompiler = { compile(schema: unknown): ValidateFunction };
const AjvCtor = AjvModule as unknown as new (options?: AjvOptions) => AjvCompiler;
const ajv = new AjvCtor({ allErrors: true, allowUnionTypes: true });

type ChangeAvailability = { connectorId: number; type: 'Operative' | 'Inoperative' };
const changeAvailabilitySchema: JSONSchemaType<ChangeAvailability> = {
  type: 'object',
  properties: {
    connectorId: { type: 'integer', minimum: 0 },
    type: { type: 'string', enum: ['Operative', 'Inoperative'] }
  },
  required: ['connectorId', 'type'],
  additionalProperties: true
};

type ChangeConfiguration = { key: string; value: string };
const changeConfigurationSchema: JSONSchemaType<ChangeConfiguration> = {
  type: 'object',
  properties: {
    key: { type: 'string', minLength: 1 },
    value: { type: 'string' }
  },
  required: ['key', 'value'],
  additionalProperties: true
};

type GetConfiguration = { key?: string[] };
const getConfigurationSchema: JSONSchemaType<GetConfiguration> = {
  type: 'object',
  properties: {
    key: { type: 'array', items: { type: 'string' }, nullable: true }
  },
  required: [],
  additionalProperties: true
};

const clearCacheSchema = {
  type: 'object',
  additionalProperties: true
} as const;

const chargingProfileSchema = {
  type: 'object',
  properties: {
    chargingProfileId: { type: 'integer' },
    transactionId: { type: 'integer' },
    stackLevel: { type: 'integer', minimum: 0 },
    chargingProfilePurpose: { type: 'string', enum: ['ChargePointMaxProfile', 'TxDefaultProfile', 'TxProfile'] },
    chargingProfileKind: { type: 'string', enum: ['Absolute', 'Recurring', 'Relative'] },
    recurrencyKind: { type: 'string', enum: ['Daily', 'Weekly'] },
    validFrom: { type: 'string' },
    validTo: { type: 'string' },
    chargingSchedule: {
      type: 'object',
      properties: {
        duration: { type: 'integer', minimum: 0 },
        startSchedule: { type: 'string' },
        chargingRateUnit: { type: 'string', enum: ['A', 'W'] },
        chargingSchedulePeriod: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              startPeriod: { type: 'integer', minimum: 0 },
              limit: { type: 'number', minimum: 0 },
              numberPhases: { type: 'integer', minimum: 1, maximum: 3 }
            },
            required: ['startPeriod', 'limit']
          }
        },
        minChargingRate: { type: 'number' }
      },
      required: ['chargingRateUnit', 'chargingSchedulePeriod']
    }
  },
  required: ['chargingProfileId', 'stackLevel', 'chargingProfilePurpose', 'chargingProfileKind', 'chargingSchedule']
} as const;

const setChargingProfileSchema = {
  type: 'object',
  properties: {
    connectorId: { type: 'integer', minimum: 0 },
    csChargingProfiles: chargingProfileSchema
  },
  required: ['connectorId', 'csChargingProfiles']
} as const;

const clearChargingProfileSchema = {
  type: 'object',
  properties: {
    id: { type: 'integer' },
    connectorId: { type: 'integer', minimum: 0 },
    chargingProfilePurpose: chargingProfileSchema.properties.chargingProfilePurpose,
    stackLevel: { type: 'integer', minimum: 0 }
  }
} as const;

const getCompositeScheduleSchema = {
  type: 'object',
  properties: {
    connectorId: { type: 'integer', minimum: 0 },
    duration: { type: 'integer', minimum: 0 },
    chargingRateUnit: { type: 'string', enum: ['A', 'W'] }
  },
  required: ['connectorId', 'duration']
} as const;

const remoteStartSchema = {
  type: 'object',
  properties: {
    connectorId: { type: 'integer', minimum: 0, nullable: true },
    idTag: { type: 'string', minLength: 1 },
    chargingProfile: chargingProfileSchema
  },
  required: ['idTag'],
  additionalProperties: true
} as const;

type RemoteStopTransaction = { transactionId?: number; connectorId?: number };
const remoteStopSchema: JSONSchemaType<RemoteStopTransaction> = {
  type: 'object',
  properties: {
    transactionId: { type: 'integer', nullable: true },
    connectorId: { type: 'integer', nullable: true }
  },
  required: [],
  anyOf: [
    { required: ['transactionId'] },
    { required: ['connectorId'] }
  ],
  additionalProperties: true
};

type Reset = { type?: 'Soft' | 'Hard' };
const resetSchema: JSONSchemaType<Reset> = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: ['Soft', 'Hard'], nullable: true }
  },
  required: [],
  additionalProperties: true
};

type UnlockConnector = { connectorId: number };
const unlockConnectorSchema: JSONSchemaType<UnlockConnector> = {
  type: 'object',
  properties: {
    connectorId: { type: 'integer', minimum: 1 }
  },
  required: ['connectorId'],
  additionalProperties: true
};

type UpdateFirmware = {
  location: string;
  retrieveDate: string;
  retries?: number;
  retryInterval?: number;
  checksum?: string;
  version?: string;
};
const updateFirmwareSchema: JSONSchemaType<UpdateFirmware> = {
  type: 'object',
  properties: {
    location: { type: 'string', minLength: 1 },
    retrieveDate: { type: 'string', minLength: 1 },
    retries: { type: 'integer', nullable: true },
    retryInterval: { type: 'integer', nullable: true },
    checksum: { type: 'string', nullable: true },
    version: { type: 'string', nullable: true }
  },
  required: ['location', 'retrieveDate'],
  additionalProperties: true
};

type GetDiagnostics = { location: string; retries?: number; retryInterval?: number; startTime?: string; stopTime?: string };
const getDiagnosticsSchema: JSONSchemaType<GetDiagnostics> = {
  type: 'object',
  properties: {
    location: { type: 'string', minLength: 1 },
    retries: { type: 'integer', nullable: true },
    retryInterval: { type: 'integer', nullable: true },
    startTime: { type: 'string', nullable: true },
    stopTime: { type: 'string', nullable: true }
  },
  required: ['location'],
  additionalProperties: true
};

type TriggerMessage = { requestedMessage: string; connectorId?: number };
const triggerMessageSchema: JSONSchemaType<TriggerMessage> = {
  type: 'object',
  properties: {
    requestedMessage: { type: 'string', minLength: 1 },
    connectorId: { type: 'integer', nullable: true }
  },
  required: ['requestedMessage'],
  additionalProperties: true
};

type ReserveNow = { connectorId: number; expiryDate: string; idTag: string; reservationId: number; parentIdTag?: string };
const reserveNowSchema: JSONSchemaType<ReserveNow> = {
  type: 'object',
  properties: {
    connectorId: { type: 'integer', minimum: 0 },
    expiryDate: { type: 'string', minLength: 1 },
    idTag: { type: 'string', minLength: 1 },
    reservationId: { type: 'integer' },
    parentIdTag: { type: 'string', nullable: true }
  },
  required: ['connectorId', 'expiryDate', 'idTag', 'reservationId'],
  additionalProperties: true
};

type CancelReservation = { reservationId: number };
const cancelReservationSchema: JSONSchemaType<CancelReservation> = {
  type: 'object',
  properties: {
    reservationId: { type: 'integer' }
  },
  required: ['reservationId'],
  additionalProperties: true
};

const sendLocalListSchema = {
  type: 'object',
  properties: {
    listVersion: { type: 'integer' },
    updateType: { type: 'string', enum: ['Differential', 'Full'] },
    localAuthorizationList: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          idTag: { type: 'string', minLength: 1 },
          idTagInfo: {
            type: 'object',
            properties: { status: { type: 'string', enum: ['Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx'] }, expiryDate: { type: 'string' } },
            required: ['status']
          }
        },
        required: ['idTag']
      }
    }
  },
  required: ['listVersion', 'updateType']
} as const;

const validators = {
  ChangeAvailability: ajv.compile(changeAvailabilitySchema),
  ChangeConfiguration: ajv.compile(changeConfigurationSchema),
  GetConfiguration: ajv.compile(getConfigurationSchema),
  ClearCache: ajv.compile(clearCacheSchema),
  RemoteStartTransaction: ajv.compile(remoteStartSchema),
  RemoteStopTransaction: ajv.compile(remoteStopSchema),
  Reset: ajv.compile(resetSchema),
  UnlockConnector: ajv.compile(unlockConnectorSchema),
  UpdateFirmware: ajv.compile(updateFirmwareSchema),
  GetDiagnostics: ajv.compile(getDiagnosticsSchema),
  TriggerMessage: ajv.compile(triggerMessageSchema),
  ReserveNow: ajv.compile(reserveNowSchema),
  CancelReservation: ajv.compile(cancelReservationSchema),
  SetChargingProfile: ajv.compile(setChargingProfileSchema),
  ClearChargingProfile: ajv.compile(clearChargingProfileSchema),
  GetCompositeSchedule: ajv.compile(getCompositeScheduleSchema),
  SendLocalList: ajv.compile(sendLocalListSchema)
} as const;

type ValidationResult = { valid: true } | ({ valid: false } & Refusal);

/** Whether the charger can handle this request of the CSMS. */
export function validateCsCall(action: string, payload: unknown): ValidationResult {
  const validator = (validators as Record<string, ValidateFunction>)[action];
  const refusal = refuseRequest(action, payload) ?? (validator && !validator(payload) ? refusalOf(validator.errors) : null);
  return refusal ? { valid: false, ...refusal } : { valid: true };
}
