/**
 * Names that describe what code does with data. They are kept in fingerprints;
 * every other identifier is treated as interchangeable.
 */
const KNOWN = new Set([
  'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'some', 'every', 'includes', 'indexOf', 'lastIndexOf', 'push', 'pop', 'shift', 'unshift', 'slice',
  'splice', 'concat', 'join', 'split', 'sort', 'reverse', 'flat', 'flatMap', 'fill', 'at',
  'keys', 'values', 'entries', 'assign', 'freeze', 'fromEntries', 'from', 'isArray', 'length',
  'toLowerCase', 'toUpperCase', 'trim', 'trimStart', 'trimEnd', 'startsWith', 'endsWith', 'replace',
  'replaceAll', 'match', 'matchAll', 'test', 'exec', 'padStart', 'padEnd', 'substring', 'substr',
  'charAt', 'toString', 'toFixed', 'localeCompare', 'normalize', 'repeat',
  'parse', 'stringify', 'then', 'catch', 'finally', 'all', 'allSettled', 'race', 'any', 'resolve', 'reject',
  'Object', 'Array', 'JSON', 'Math', 'Number', 'String', 'Boolean', 'Date', 'Promise', 'Set', 'Map',
  'WeakMap', 'Error', 'RegExp', 'Symbol', 'BigInt', 'Reflect', 'URL', 'URLSearchParams', 'FormData', 'Blob',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'isInteger', 'min', 'max', 'round', 'floor', 'ceil', 'abs',
  'add', 'has', 'get', 'set', 'delete', 'clear', 'size',
  'console', 'log', 'warn', 'error', 'fetch', 'now', 'getTime', 'toISOString', 'encodeURIComponent',
  'decodeURIComponent', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'useState', 'useEffect', 'useMemo', 'useCallback', 'useRef', 'useReducer', 'useContext',
  'useLayoutEffect', 'useSelector', 'useDispatch', 'useNavigate', 'useParams', 'useLocation',
  'undefined', 'NaN', 'Infinity', 'arguments',
]);

const GLOBAL_OBJECTS = new Set([
  'Object', 'Array', 'JSON', 'Math', 'Number', 'String', 'Promise', 'Date', 'console', 'Reflect', 'Symbol',
]);

module.exports = { KNOWN, GLOBAL_OBJECTS };
