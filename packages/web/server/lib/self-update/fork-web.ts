export const manualWebUpdate = 'Install the new OpenChamber fork Web tarball using the same installation method. For Docker, rebuild the image with WEB_PACKAGE.';

export const forkWebUpdateStatus = (currentVersion: string) => ({
  available: false, currentVersion, installBlocked: 'manual-install', updateOwner: 'manual', body: manualWebUpdate,
});
