// Method names of the JavaScript standard library, plus common emitter/stream/handle names: an unresolved
// `x.name()` with one of them says nothing about which repo method runs, so it gets no MayCall link.
// A frozen literal on purpose: computing it at runtime would make the index depend on the Node version.
const NAMES = `
  __defineGetter__ __defineSetter__ __lookupGetter__ __lookupSetter__ assign constructor create defineProperties
  defineProperty entries freeze fromEntries getOwnPropertyDescriptor getOwnPropertyDescriptors getOwnPropertyNames
  getOwnPropertySymbols getPrototypeOf groupBy hasOwn hasOwnProperty is isExtensible isFrozen isPrototypeOf isSealed
  keys preventExtensions propertyIsEnumerable seal setPrototypeOf toLocaleString toString valueOf values
  apply bind call
  at concat copyWithin every fill filter find findIndex findLast findLastIndex flat flatMap forEach from fromAsync
  includes indexOf isArray join lastIndexOf map of pop push reduce reduceRight reverse shift slice some sort splice
  toReversed toSorted toSpliced unshift with
  anchor big blink bold charAt charCodeAt codePointAt endsWith fixed fontcolor fontsize fromCharCode fromCodePoint
  isWellFormed italics link localeCompare match matchAll normalize padEnd padStart raw repeat replace replaceAll search
  small split startsWith strike sub substr substring sup toLocaleLowerCase toLocaleUpperCase toLowerCase toUpperCase
  toWellFormed trim trimEnd trimLeft trimRight trimStart
  asIntN asUintN isFinite isInteger isNaN isSafeInteger parseFloat parseInt toExponential toFixed toPrecision
  abs acos acosh asin asinh atan atan2 atanh cbrt ceil clz32 cos cosh exp expm1 f16round floor fround hypot imul log
  log10 log1p log2 max min pow random round sign sin sinh sqrt sumPrecise tan tanh trunc
  UTC getDate getDay getFullYear getHours getMilliseconds getMinutes getMonth getSeconds getTime getTimezoneOffset
  getUTCDate getUTCDay getUTCFullYear getUTCHours getUTCMilliseconds getUTCMinutes getUTCMonth getUTCSeconds getYear now
  setDate setFullYear setHours setMilliseconds setMinutes setMonth setSeconds setTime setUTCDate setUTCFullYear
  setUTCHours setUTCMilliseconds setUTCMinutes setUTCMonth setUTCSeconds setYear toDateString toGMTString toISOString
  toJSON toLocaleDateString toLocaleTimeString toTemporalInstant toTimeString toUTCString
  compile escape exec test
  add clear delete deref difference get getOrInsert getOrInsertComputed has intersection isDisjointFrom isSubsetOf
  isSupersetOf register set symmetricDifference union unregister
  all allSettled any catch finally race reject resolve then try withResolvers
  for keyFor isRawJSON parse rawJSON stringify
  construct deleteProperty ownKeys
  drop next return take throw toArray zip
  captureStackTrace isError
  fromBase64 fromHex getBigInt64 getBigUint64 getFloat16 getFloat32 getFloat64 getInt16 getInt32 getInt8 getUint16
  getUint32 getUint8 grow isView resize setBigInt64 setBigUint64 setFloat16 setFloat32 setFloat64 setFromBase64
  setFromHex setInt16 setInt32 setInt8 setUint16 setUint32 setUint8 subarray toBase64 toHex transfer
  transferToFixedLength
  assert context count countReset createTask debug dir dirxml error group groupCollapsed groupEnd info profile
  profileEnd table time timeEnd timeLog timeStamp trace warn
  addListener close destroy dispatchEvent emit addEventListener end off on once open pipe read removeEventListener
  removeListener write
`;

export const STANDARD_NAMES: ReadonlySet<string> = new Set(NAMES.trim().split(/\s+/));
