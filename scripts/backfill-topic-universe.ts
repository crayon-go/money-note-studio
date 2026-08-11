import { db } from "../src/lib/db";
import { intSetting } from "../src/lib/settings";
import { candidatePoolTarget } from "../src/lib/topic-universe";
import { backfillTopicUniverse } from "../src/lib/topic-universe-backfill";

const connection = db();
try {
  const result = backfillTopicUniverse(connection);
  // 원시 SELECT + `?? 4` 폴백이었다. 레지스트리 기본값(1)과 달라 스크립트만 다른 수를 봤다.
  const dailyPublishCount = intSetting("daily_publish_count");
  console.log(JSON.stringify({
    ...result,
    dailyPublishCount,
    candidatePoolTarget: candidatePoolTarget(dailyPublishCount),
  }, null, 2));
} finally {
  connection.close();
}
