import AjvModule from 'ajv';
import type { ErrorObject, Options as AjvOptions, ValidateFunction } from 'ajv';

/** Something the CSMS sent that OCPP 1.6 does not allow. */
export type ProtocolViolation = {
  ts: string;
  /** The action of the request, or of the request that was answered. */
  action?: string;
  kind: 'request' | 'answer' | 'message';
  problem: string;
  payload: unknown;
};

const DATE_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/i;

const AjvCtor = AjvModule as unknown as new (options?: AjvOptions) => { compile(schema: unknown): ValidateFunction };
const ajv = new AjvCtor({
  allErrors: true,
  formats: {
    'date-time': (value: string) => DATE_TIME.test(value) && !Number.isNaN(Date.parse(value)),
    uri: (value: string) => URL.canParse(value),
  },
});

type Schema = Record<string, unknown>;
const integer: Schema = { type: 'integer' };
const number: Schema = { type: 'number' };
const dateTime: Schema = { type: 'string', format: 'date-time' };
const uri: Schema = { type: 'string', format: 'uri' };
const text = (maxLength?: number): Schema => ({ type: 'string', ...(maxLength ? { maxLength } : {}) });
const oneOf = (...values: string[]): Schema => ({ type: 'string', enum: values });
const list = (items: Schema): Schema => ({ type: 'array', items });
/** Fields ending in ? are optional; anything else is not allowed. */
function object(fields: Record<string, Schema>): Schema {
  const names = Object.keys(fields);
  return {
    type: 'object',
    properties: Object.fromEntries(names.map(name => [name.replace('?', ''), fields[name]])),
    required: names.filter(name => !name.endsWith('?')),
    additionalProperties: false,
  };
}

const idTag = text(20);
const idTagInfo = object({
  status: oneOf('Accepted', 'Blocked', 'Expired', 'Invalid', 'ConcurrentTx'),
  'expiryDate?': dateTime,
  'parentIdTag?': idTag,
});
const purpose = oneOf('ChargePointMaxProfile', 'TxDefaultProfile', 'TxProfile');
const rateUnit = oneOf('A', 'W');
const chargingProfile = object({
  chargingProfileId: integer,
  'transactionId?': integer,
  stackLevel: integer,
  chargingProfilePurpose: purpose,
  chargingProfileKind: oneOf('Absolute', 'Recurring', 'Relative'),
  'recurrencyKind?': oneOf('Daily', 'Weekly'),
  'validFrom?': dateTime,
  'validTo?': dateTime,
  chargingSchedule: object({
    'duration?': integer,
    'startSchedule?': dateTime,
    chargingRateUnit: rateUnit,
    chargingSchedulePeriod: list(object({ startPeriod: integer, limit: number, 'numberPhases?': integer })),
    'minChargingRate?': number,
  }),
});

const certificateType = oneOf('CentralSystemRootCertificate', 'ManufacturerRootCertificate');

/** What the CSMS may ask, by action. */
const requests: Record<string, Schema> = {
  CancelReservation: object({ reservationId: integer }),
  ChangeAvailability: object({ connectorId: integer, type: oneOf('Inoperative', 'Operative') }),
  ChangeConfiguration: object({ key: text(50), value: text(500) }),
  CertificateSigned: object({ certificateChain: text(10_000) }),
  ClearCache: object({}),
  ClearChargingProfile: object({ 'id?': integer, 'connectorId?': integer, 'chargingProfilePurpose?': purpose, 'stackLevel?': integer }),
  DataTransfer: object({ vendorId: text(255), 'messageId?': text(50), 'data?': text() }),
  DeleteCertificate: object({
    certificateHashData: object({
      hashAlgorithm: oneOf('SHA256', 'SHA384', 'SHA512'), issuerNameHash: text(128), issuerKeyHash: text(128), serialNumber: text(40),
    }),
  }),
  ExtendedTriggerMessage: object({
    requestedMessage: oneOf(
      'BootNotification', 'FirmwareStatusNotification', 'Heartbeat', 'LogStatusNotification', 'MeterValues',
      'SignChargePointCertificate', 'StatusNotification'),
    'connectorId?': integer,
  }),
  GetCompositeSchedule: object({ connectorId: integer, duration: integer, 'chargingRateUnit?': rateUnit }),
  GetConfiguration: object({ 'key?': list(text(50)) }),
  GetDiagnostics: object({ location: uri, 'retries?': integer, 'retryInterval?': integer, 'startTime?': dateTime, 'stopTime?': dateTime }),
  GetInstalledCertificateIds: object({ certificateType }),
  GetLocalListVersion: object({}),
  GetLog: object({
    logType: oneOf('DiagnosticsLog', 'SecurityLog'),
    requestId: integer,
    'retries?': integer,
    'retryInterval?': integer,
    log: object({ remoteLocation: text(512), 'oldestTimestamp?': dateTime, 'latestTimestamp?': dateTime }),
  }),
  InstallCertificate: object({ certificateType, certificate: text(5_500) }),
  RemoteStartTransaction: object({ 'connectorId?': integer, idTag, 'chargingProfile?': chargingProfile }),
  RemoteStopTransaction: object({ transactionId: integer }),
  ReserveNow: object({ connectorId: integer, expiryDate: dateTime, idTag, 'parentIdTag?': idTag, reservationId: integer }),
  Reset: object({ type: oneOf('Hard', 'Soft') }),
  SendLocalList: object({
    listVersion: integer,
    'localAuthorizationList?': list(object({ idTag, 'idTagInfo?': idTagInfo })),
    updateType: oneOf('Differential', 'Full'),
  }),
  SetChargingProfile: object({ connectorId: integer, csChargingProfiles: chargingProfile }),
  SignedUpdateFirmware: object({
    'retries?': integer,
    'retryInterval?': integer,
    requestId: integer,
    firmware: object({
      location: text(512), retrieveDateTime: dateTime, 'installDateTime?': dateTime, signingCertificate: text(5_500), signature: text(800),
    }),
  }),
  TriggerMessage: object({
    requestedMessage: oneOf(
      'BootNotification', 'DiagnosticsStatusNotification', 'FirmwareStatusNotification', 'Heartbeat', 'MeterValues', 'StatusNotification'),
    'connectorId?': integer,
  }),
  UnlockConnector: object({ connectorId: integer }),
  UpdateFirmware: object({ location: uri, 'retries?': integer, retrieveDate: dateTime, 'retryInterval?': integer }),
};

/** How the CSMS must answer the charger, by action. */
const answers: Record<string, Schema> = {
  Authorize: object({ idTagInfo }),
  BootNotification: object({ status: oneOf('Accepted', 'Pending', 'Rejected'), currentTime: dateTime, interval: integer }),
  DataTransfer: object({ status: oneOf('Accepted', 'Rejected', 'UnknownMessageId', 'UnknownVendorId'), 'data?': text() }),
  DiagnosticsStatusNotification: object({}),
  FirmwareStatusNotification: object({}),
  Heartbeat: object({ currentTime: dateTime }),
  LogStatusNotification: object({}),
  MeterValues: object({}),
  SecurityEventNotification: object({}),
  SignCertificate: object({ status: oneOf('Accepted', 'Rejected') }),
  SignedFirmwareStatusNotification: object({}),
  StartTransaction: object({ idTagInfo, transactionId: integer }),
  StatusNotification: object({}),
  StopTransaction: object({ 'idTagInfo?': idTagInfo }),
};

const ERROR_CODES = [
  'NotImplemented', 'NotSupported', 'InternalError', 'ProtocolError', 'SecurityError', 'FormationViolation',
  'PropertyConstraintViolation', 'TypeConstraintViolation', 'GenericError',
  'OccurenceConstraintViolation', 'OccurrenceConstraintViolation', // the first is how OCPP 1.6 spells it
];

const compiled = new Map<Schema, ValidateFunction>();

function errorsIn(schema: Schema | undefined, payload: unknown): ErrorObject[] {
  if (!schema) return []; // a vendor's own action
  let validate = compiled.get(schema);
  if (!validate) compiled.set(schema, validate = ajv.compile(schema));
  return validate(payload) ? [] : validate.errors ?? [];
}

const check = (schema: Schema | undefined, payload: unknown) => errorsIn(schema, payload).map(describe);

function describe({ instancePath, keyword, params, message }: ErrorObject): string {
  const field = instancePath.slice(1).replace(/\/(\d+)/g, '[$1]').replaceAll('/', '.');
  const inField = (name: string) => (field ? `${field}.${name}` : name);
  switch (keyword) {
    case 'required': return `${inField(params.missingProperty)} is missing`;
    case 'additionalProperties': return `${inField(params.additionalProperty)} is not part of OCPP 1.6`;
    case 'enum': return `${field} must be one of ${params.allowedValues.join(', ')}`;
    case 'format': return `${field} must be a valid ${params.format === 'uri' ? 'URI' : 'date and time with a time zone'}`;
    default: return `${field || 'the payload'} ${message}`;
  }
}

export type Refusal = { code: string; message: string };

/** The error code that OCPP-J has for a payload with these errors. */
export function refusalOf(errors: ErrorObject[] | null | undefined): Refusal | null {
  if (!errors?.length) return null;
  const codeOf = ({ keyword, instancePath }: ErrorObject) => {
    if (keyword === 'type') return instancePath === '' ? 'FormationViolation' : 'TypeConstraintViolation';
    if (keyword === 'required') return 'ProtocolError';
    if (keyword === 'minItems' || keyword === 'maxItems') return 'OccurenceConstraintViolation';
    return 'PropertyConstraintViolation';
  };
  // What is missing or of the wrong type says more than a value that is out of range
  const first = errors.find(error => codeOf(error) !== 'PropertyConstraintViolation') ?? errors[0];
  return { code: codeOf(first), message: describe(first) };
}

/**
 * Why the charger cannot handle a request. It overlooks extra fields and a date without a time zone, and answers
 * an unknown requestedMessage with the status NotImplemented.
 */
export const refuseRequest = (action: string, payload: unknown) => refusalOf(errorsIn(requests[action], payload).filter(
  ({ keyword, instancePath }) => !['additionalProperties', 'format'].includes(keyword) && !(keyword === 'enum' && instancePath === '/requestedMessage')));

export const isKnownRequest = (action: string) => Object.hasOwn(requests, action);
export const checkRequest = (action: string, payload: unknown) => check(requests[action], payload);
export const checkAnswer = (action: string, payload: unknown) => check(answers[action], payload);
export const checkErrorCode = (code: unknown) =>
  (ERROR_CODES.includes(String(code)) ? [] : [`${JSON.stringify(code)} is not an OCPP error code`]);

export function formatViolation({ action, kind, problem, payload }: ProtocolViolation): string {
  return `${[action, kind].filter(Boolean).join(' ')}: ${problem}. Received ${JSON.stringify(payload)}`;
}
