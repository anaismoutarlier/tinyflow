/** Own-property check that also works on objects without a prototype. */
export function hasOwn(object: object, key: PropertyKey): boolean {
	return Object.prototype.hasOwnProperty.call(object, key);
}
