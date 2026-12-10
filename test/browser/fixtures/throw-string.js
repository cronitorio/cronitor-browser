// Loaded on demand: a script file that throws a string, which has no stack of its own.
function throwString() {
  throw 'a string thrown by a script';
}
throwString();
