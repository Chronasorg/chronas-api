/**
 * A stand-in for the AWS CLI, for testing infra/api-edge scripts without AWS:
 * jwt-secret-ssm.sh (server/tests/integration/jwt-secret-ssm.test.js) and
 * web-function.sh rollback (web-function-rollback.test.js).
 *
 * State lives in $STUB_STATE: secret-string.txt (the SecretString of the
 * Secrets Manager secret) and, once created, parameter.json
 * ({ Type, KeyId, Tier, Version, Value }). Every argv is appended to
 * calls.log, so a test can check that no value reached a command line.
 * Calls without --profile $STUB_PROFILE fail, STUB_HANG=<command> makes
 * that command wait STUB_HANG_MS (default 5000) first, and STUB_PUT_ERROR
 * makes put-parameter fail.
 *
 * For web-function.sh: endpoint.txt (the routed revision id),
 * revisions/<id>.json (get-web-function-revision output), secret.json
 * (describe-secret output; missing = ResourceNotFoundException),
 * policies.json ({ name: id } of the custom cache policies) and
 * distribution-config.json (get-distribution-config output). STUB_FAIL=<command>
 * makes that command fail with AccessDenied.
 *
 * For policies.sh, apply-cloudfront.sh and snapshot.sh
 * (api-edge-policies.test.js): cache-policy-configs.json ({ id: config }),
 * response-headers-policies.json ({ name: id }) and
 * response-headers-policy-configs.json ({ id: config }). The create commands
 * add to them (ids "created-<name>"); update-distribution checks --if-match
 * against the stored ETag and stores the new config under ETag "E<n+1>".
 *
 * For edge-logs.sh (api-edge-logs.test.js): logs.json holds
 * { sources, destinations, deliveries, groups: { <region>: [logGroup] } } as
 * the describe commands print them. The create and put commands refuse what
 * CloudWatch Logs refuses: a second delivery source for the same resource, a
 * different output format for an existing destination, a second delivery for
 * the same pair, and deleting a source or destination a delivery still uses.
 */
import fs from 'fs';
import path from 'path';

const state = process.env.STUB_STATE;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, 'calls.log'), `${JSON.stringify(args)}\n`);

const option = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const FLAGS = new Set(['--with-decryption', '--generate-cli-skeleton']);
const words = [];
for (let i = 0; i < args.length; i += 1) {
  if (!args[i].startsWith('--')) words.push(args[i]);
  else if (!FLAGS.has(args[i])) i += 1;
}
const [service, command] = words;

function fail(code, message) {
  process.stderr.write(`An error occurred (${code}) when calling the operation: ${message}\n`);
  process.exit(254);
}

if (option('--profile') !== process.env.STUB_PROFILE) fail('Stub', 'unexpected profile');
if (process.env.STUB_HANG === command) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.STUB_HANG_MS || 5000));
}

const parameterFile = path.join(state, 'parameter.json');
const parameter = () => (fs.existsSync(parameterFile) ? JSON.parse(fs.readFileSync(parameterFile, 'utf8')) : null);
const print = (text) => {
  process.stdout.write(`${text}\n`);
  process.exit(0);
};

if (service === 'configure' && command === 'get') {
  if (process.env.STUB_CLI_HISTORY) print(process.env.STUB_CLI_HISTORY);
  process.exit(1);
}
if (service === 'sts' && command === 'get-caller-identity') print(process.env.STUB_ACCOUNT || '937826731833');
if (service === 'secretsmanager' && command === 'get-secret-value') {
  if (option('--query') !== 'SecretString' || option('--output') !== 'json') fail('Stub', 'unexpected output');
  print(JSON.stringify(fs.readFileSync(path.join(state, 'secret-string.txt'), 'utf8'), null, 4));
}
if (service === 'ssm' && command === 'describe-parameters') {
  const p = parameter();
  if (option('--output') === 'text') print(p ? [p.Type, p.KeyId ?? 'None', p.Tier, p.Version].join('\t') : 'None');
  const metadata = p ? [{ Name: '/chronas/jwt-secret', Type: p.Type, KeyId: p.KeyId, Tier: p.Tier, Version: p.Version }] : [];
  print(JSON.stringify({ Parameters: metadata }, null, 4));
}
if (service === 'ssm' && command === 'get-parameter') {
  const p = parameter();
  if (!p) fail('ParameterNotFound', '');
  if (!args.includes('--with-decryption')) fail('Stub', 'expected --with-decryption');
  if (option('--query') !== 'Parameter.Value' || option('--output') !== 'json') fail('Stub', 'unexpected output');
  print(JSON.stringify(p.Value, null, 4));
}
if (service === 'ssm' && command === 'put-parameter') {
  if (parameter()) fail('ParameterAlreadyExists', 'The parameter already exists.');
  const file = option('--cli-input-json').replace(/^file:\/\//, '');
  const input = JSON.parse(fs.readFileSync(file, 'utf8'));
  // STUB_PUT_ERROR=<code>: fail with a message that quotes the value.
  if (process.env.STUB_PUT_ERROR) fail(process.env.STUB_PUT_ERROR, `Value '${input.Value}' was not accepted`);
  fs.writeFileSync(path.join(state, 'put-input.json'), JSON.stringify({
    mode: (fs.statSync(file).mode & 0o777).toString(8),
    keys: Object.keys(input).sort(),
    Tags: input.Tags
  }));
  fs.writeFileSync(parameterFile, JSON.stringify({ Type: input.Type, KeyId: input.KeyId, Tier: input.Tier, Version: 1, Value: input.Value }));
  print('1');
}
if (process.env.STUB_FAIL === command) fail('AccessDenied', `stub refuses ${command}`);
const stateFile = name => path.join(state, name);
const readState = name => (fs.existsSync(stateFile(name)) ? fs.readFileSync(stateFile(name), 'utf8') : null);
if (service === 'lambda-web') {
  if (command === 'help') process.exit(0);
  if (command === 'get-web-function-endpoint') {
    if (option('--query') !== 'revisionWeights[0].revisionId') fail('Stub', 'unexpected query');
    print(readState('endpoint.txt').trim());
  }
  if (command === 'get-web-function-revision') {
    const revision = readState(path.join('revisions', `${option('--revision-id')}.json`));
    if (!revision) fail('ResourceNotFoundException', 'Revision not found');
    print(revision.trim());
  }
  if (command === 'update-web-function-endpoint') {
    fs.writeFileSync(stateFile('endpoint.txt'), JSON.parse(option('--revision-weights'))[0].revisionId);
    print('InProgress');
  }
  if (command === 'wait') process.exit(0);
}
if (service === 'secretsmanager' && command === 'describe-secret') {
  const secret = readState('secret.json');
  if (!secret) fail('ResourceNotFoundException', 'Secrets Manager can\'t find the specified secret.');
  print(secret.trim());
}
if (service === 'cloudfront' && command === 'list-cache-policies') {
  const name = /Name=='([^']+)'/.exec(option('--query') || '')?.[1];
  const policies = JSON.parse(readState('policies.json') || '{}');
  print(policies[name] || 'None');
}
if (service === 'cloudfront' && command === 'get-distribution-config') print(readState('distribution-config.json').trim());

const readJson = (name, fallback = {}) => JSON.parse(readState(name) || JSON.stringify(fallback));
const writeJson = (name, value) => fs.writeFileSync(stateFile(name), JSON.stringify(value, null, 2));
const fileArgument = name => JSON.parse(fs.readFileSync(option(name).replace(/^file:\/\//, ''), 'utf8'));
// get-*-policy-config: the config alone with --query <key>, else with the ETag.
function printPolicyConfig(configsFile, key) {
  const config = readJson(configsFile)[option('--id')];
  if (!config) fail('NoSuchPolicy', 'The policy does not exist.');
  print(JSON.stringify(option('--query') === key ? config : { ETag: 'EP1', [key]: config }, null, 4));
}
function createPolicy(namesFile, configsFile, inputOption, resultKey) {
  const config = fileArgument(inputOption);
  const names = readJson(namesFile);
  if (names[config.Name]) fail('PolicyAlreadyExists', 'A policy with this name already exists.');
  const id = `created-${config.Name}`;
  writeJson(namesFile, { ...names, [config.Name]: id });
  writeJson(configsFile, { ...readJson(configsFile), [id]: config });
  if (option('--query') !== `${resultKey}.Id`) fail('Stub', 'unexpected query');
  print(id);
}
if (service === 'cloudfront') {
  if (command === 'get-cache-policy-config') printPolicyConfig('cache-policy-configs.json', 'CachePolicyConfig');
  if (command === 'list-response-headers-policies') {
    if (option('--type') !== 'custom') fail('Stub', 'expected --type custom');
    const name = /Name=='([^']+)'/.exec(option('--query') || '')?.[1];
    print(readJson('response-headers-policies.json')[name] || 'None');
  }
  if (command === 'get-response-headers-policy-config') printPolicyConfig('response-headers-policy-configs.json', 'ResponseHeadersPolicyConfig');
  if (command === 'create-cache-policy') createPolicy('policies.json', 'cache-policy-configs.json', '--cache-policy-config', 'CachePolicy');
  if (command === 'create-response-headers-policy') {
    createPolicy('response-headers-policies.json', 'response-headers-policy-configs.json', '--response-headers-policy-config', 'ResponseHeadersPolicy');
  }
  if (command === 'update-distribution' && args.includes('--generate-cli-skeleton')) {
    print(JSON.stringify({ DistributionConfig: { Origins: { Items: [{ CustomOriginConfig: { OriginHttpVersion: 'http1.1' } }] } } }));
  }
  if (command === 'update-distribution') {
    const current = readJson('distribution-config.json');
    if (option('--if-match') !== current.ETag) fail('PreconditionFailed', 'The If-Match version is missing or not valid.');
    const etag = `E${Number(current.ETag.slice(1)) + 1}`;
    writeJson('distribution-config.json', { ETag: etag, DistributionConfig: fileArgument('--distribution-config') });
    print('InProgress');
  }
  if (command === 'get-distribution') print(JSON.stringify({ Status: 'Deployed', LastModifiedTime: '2026-12-11T00:00:00Z', DomainName: 'd24mkpax7rmotx.cloudfront.net' }));
  if (command === 'create-invalidation') print('I-STUB');
  if (command === 'wait') process.exit(0);
}
if (service === 'route53' && command === 'list-resource-record-sets') print('[]');

// All values of a list option (--record-fields a b c), up to the next option.
const listOption = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const values = [];
  for (let j = i + 1; j < args.length && !args[j].startsWith('--'); j += 1) values.push(args[j]);
  return values;
};
const shorthandMap = value => Object.fromEntries(String(value || '').split(',').filter(Boolean).map(pair => pair.split('=')));
if (service === 'logs') {
  const region = option('--region') || 'eu-west-1';
  const logs = readJson('logs.json', { sources: [], destinations: [], deliveries: [], groups: {} });
  const save = () => writeJson('logs.json', logs);
  const groups = (logs.groups[region] = logs.groups[region] || []);
  const edgeOnly = () => { if (region !== 'us-east-1') fail('Stub', `${command} in ${region}; CloudFront vended logs are in us-east-1`); };
  const answer = (object, queryKey, queried) => print(option('--query') === queryKey ? queried : JSON.stringify(object, null, 4));
  switch (command) {
  case 'describe-delivery-sources': edgeOnly(); print(JSON.stringify({ deliverySources: logs.sources }, null, 4)); break;
  case 'describe-delivery-destinations': edgeOnly(); print(JSON.stringify({ deliveryDestinations: logs.destinations }, null, 4)); break;
  case 'describe-deliveries': edgeOnly(); print(JSON.stringify({ deliveries: logs.deliveries }, null, 4)); break;
  case 'describe-log-groups': {
    const prefix = option('--log-group-name-prefix') || '';
    print(JSON.stringify({ logGroups: groups.filter(g => g.logGroupName.startsWith(prefix)) }, null, 4));
    break;
  }
  case 'create-log-group': {
    const name = option('--log-group-name');
    if (groups.some(g => g.logGroupName === name)) fail('ResourceAlreadyExistsException', 'The specified log group already exists');
    groups.push({ logGroupName: name, arn: `arn:aws:logs:${region}:937826731833:log-group:${name}:*`, storedBytes: 0, logGroupClass: 'STANDARD', tags: shorthandMap(option('--tags')) });
    save();
    process.exit(0);
    break;
  }
  case 'put-retention-policy': {
    const group = groups.find(g => g.logGroupName === option('--log-group-name'));
    if (!group) fail('ResourceNotFoundException', 'The specified log group does not exist.');
    group.retentionInDays = Number(option('--retention-in-days'));
    save();
    process.exit(0);
    break;
  }
  case 'delete-log-group': {
    const name = option('--log-group-name');
    if (!groups.some(g => g.logGroupName === name)) fail('ResourceNotFoundException', 'The specified log group does not exist.');
    logs.groups[region] = groups.filter(g => g.logGroupName !== name);
    save();
    process.exit(0);
    break;
  }
  case 'put-delivery-source': {
    edgeOnly();
    const name = option('--name');
    const resourceArn = option('--resource-arn');
    const logType = option('--log-type');
    if (logs.sources.some(x => x.name !== name && x.logType === logType && x.resourceArns.includes(resourceArn))) {
      fail('ConflictException', 'This ResourceId has already been used in another Delivery Source');
    }
    const source = { name, arn: `arn:aws:logs:us-east-1:937826731833:delivery-source:${name}`, resourceArns: [resourceArn], service: 'cloudfront', logType, tags: shorthandMap(option('--tags')) };
    logs.sources = [...logs.sources.filter(x => x.name !== name), source];
    save();
    answer({ deliverySource: source }, 'deliverySource.arn', source.arn);
    break;
  }
  case 'put-delivery-destination': {
    edgeOnly();
    const name = option('--name');
    const outputFormat = option('--output-format');
    const { destinationResourceArn } = shorthandMap(option('--delivery-destination-configuration'));
    const existing = logs.destinations.find(x => x.name === name);
    if (existing && existing.outputFormat !== outputFormat) fail('ValidationException', 'The output format of a delivery destination cannot be changed');
    const destination = {
      name, arn: `arn:aws:logs:us-east-1:937826731833:delivery-destination:${name}`, deliveryDestinationType: 'CWL', outputFormat,
      deliveryDestinationConfiguration: { destinationResourceArn }, tags: shorthandMap(option('--tags'))
    };
    logs.destinations = [...logs.destinations.filter(x => x.name !== name), destination];
    save();
    answer({ deliveryDestination: destination }, 'deliveryDestination.arn', destination.arn);
    break;
  }
  case 'create-delivery': {
    edgeOnly();
    const deliverySourceName = option('--delivery-source-name');
    const deliveryDestinationArn = option('--delivery-destination-arn');
    if (!logs.sources.some(x => x.name === deliverySourceName)) fail('ResourceNotFoundException', 'Delivery source not found');
    if (!logs.destinations.some(x => x.arn === deliveryDestinationArn)) fail('ResourceNotFoundException', 'Delivery destination not found');
    if (logs.deliveries.some(x => x.deliverySourceName === deliverySourceName && x.deliveryDestinationArn === deliveryDestinationArn)) {
      fail('ConflictException', 'A delivery already exists for this source and destination');
    }
    const id = `delivery${logs.deliveries.length + 1}`;
    const delivery = {
      id, arn: `arn:aws:logs:us-east-1:937826731833:delivery:${id}`, deliverySourceName, deliveryDestinationArn, deliveryDestinationType: 'CWL',
      recordFields: listOption('--record-fields'), tags: shorthandMap(option('--tags'))
    };
    logs.deliveries.push(delivery);
    save();
    answer({ delivery }, 'delivery.id', id);
    break;
  }
  case 'update-delivery-configuration': {
    edgeOnly();
    const delivery = logs.deliveries.find(x => x.id === option('--id'));
    if (!delivery) fail('ResourceNotFoundException', 'Delivery not found');
    delivery.recordFields = listOption('--record-fields');
    save();
    process.exit(0);
    break;
  }
  case 'delete-delivery': {
    edgeOnly();
    if (!logs.deliveries.some(x => x.id === option('--id'))) fail('ResourceNotFoundException', 'Delivery not found');
    logs.deliveries = logs.deliveries.filter(x => x.id !== option('--id'));
    save();
    process.exit(0);
    break;
  }
  case 'delete-delivery-source': {
    edgeOnly();
    if (logs.deliveries.some(x => x.deliverySourceName === option('--name'))) fail('ConflictException', 'The delivery source is in use');
    logs.sources = logs.sources.filter(x => x.name !== option('--name'));
    save();
    process.exit(0);
    break;
  }
  case 'delete-delivery-destination': {
    edgeOnly();
    const destination = logs.destinations.find(x => x.name === option('--name'));
    if (destination && logs.deliveries.some(x => x.deliveryDestinationArn === destination.arn)) fail('ConflictException', 'The delivery destination is in use');
    logs.destinations = logs.destinations.filter(x => x.name !== option('--name'));
    save();
    process.exit(0);
    break;
  }
  default:
  }
}
fail('Stub', `unhandled: ${args.join(' ')}`);
