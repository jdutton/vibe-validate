/**
 * isolated-vm 7 supports Node 24 and newer, so pnpm does not install it on
 * Node 22. This asks for the version, not whether the package loads: on a
 * supported Node a package that does not load has to fail the tests.
 */
export const isSandboxSupported = Number(process.versions.node.split('.')[0]) >= 24;
