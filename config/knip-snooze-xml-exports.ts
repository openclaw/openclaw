// The offline Android parser keeps these upstream modules reproducible, including their public exports.
export const snoozeXmlExportExclusions = {
  "apps/android/scripts/vendor/snooze-xml/{saxes,xml10,xml11,xmlns10}.cjs": ["exports"],
};
