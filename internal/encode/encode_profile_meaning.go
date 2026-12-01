package encode

import (
	"context"
	"fmt"
	"path"
	"strings"

	"github.com/fetburner/rokuban/internal/config"
	"github.com/fetburner/rokuban/internal/store"
)

// CheckEncodeProfileMeaning は、過去の成果物の証拠（active な encoded と作り直し
// 要求の行）を持つ名前のプロファイルが、今の設定で同じ意味（cut と container）かを
// 検査し、食い違えばエラーを返す。
//
// 録画の desired はプロファイル名の集合として凍結され、encode は実行時に、凍結した
// 名前から今の定義を引く。同じ名前のまま中身を変えると、既存の成果物と食い違う
// （active な encoded は揃っているとみなすので、作り直されない）。
// 設定から消すことは許す（満たせない desired は見え、原本は守られる）。
// 証拠が 1 つも無い名前は過去の意味が無いので対象外。
//
// cut は rel_path の profile 境界にある `.g{n}` / `.u{n}` から読む。世代番号は
// 削除後の再生成でも増えるため、cut の意味と混ぜない（media_asset_cuts は rescue で戻らない）。
// 書き手の形でない rel_path（転送先の UUID 名など）は cut の証拠に使わず、container
// だけを比べる。転送は印を運ばないので、証拠は同じ世代の全コピー（tombstone を含む）
// から読む（ListEncodedMeaningEvidence）。作り直し要求の行は cut の証拠で、container は比べない。
//
// 呼び出すのは全ロールの起動時で、HTTP の待ち受けとジョブの購読より前である。
// OpenAPI の生成ルートはロールに関係なく全プロセスに登録されるので、どのロールも、
// 作り直しの操作（ReencodeRecordingProfile）で自分の設定から cut かを判定して要求行を書き、
// 録画の desired を凍結しうる。worker は ingest の凍結・encode_reconcile・encode でも cut を読む。
// 一部のロールだけが拒むと、拒まなかったロールが食い違った設定で書く。書かれるのは要求行で、
// worker なら食い違った意味の encoded も加わる。要求行は cut の証拠なので、設定を
// cut: false のままにすると、次に起動するプロセスは（どのロールも）ここで拒む。
// 要求行は満たされても残る（消すのは api だけ）ので、証拠は消えない。未充足の要求がある間は
// until_encoded の原本を消さない（until_encoded_deletable_originals）。config.Load は DB を
// 読めないので、DB に繋いだ直後に置く。
//
// 要求行を書くとき、api は自分の設定で cut かを確かめるだけで、DB にある過去の証拠
// とは照合しない。ローリング更新の間、cut: true の api が、証拠の無い名前に
// 要求行を書き、cut: false の worker と並走する穴は、残った要求行が次の起動で拒まれる
// ことで扱う。DB と照合しようにも、凍結済み desired（recording_processing_policy.
// encode_profiles）は名前だけで cut を持たないので、証拠の無い名前には照合先が無い。
// 「cut: false の設定で、要求行だけが残っている名前は検査がエラーを返す」は
// TestCheckEncodeProfileMeaning の "request only, cut flipped" が固定する。
//
// コスト: 起動のたびに、現行世代の証拠の行と要求行を全件読む。1 件消化モード
// （ScaledJob の --once）ではジョブ 1 件ごとに 1 回になる。1 点の測定（PostgreSQL 18.6、
// Docker、encoded 10 万件・コピー 20 万行、ANALYZE 後、EXPLAIN ANALYZE の Execution Time の
// 各 3 回の中央値）では、現在のクエリが 151.9 ms、転送の tombstone を読む前の旧クエリが
// 71.4 ms。現在のクエリのプランは seq scan 3 本と hash join・hash semi join、DISTINCT の
// HashAggregate。旧クエリは seq scan 2 本と hash join、HashAggregate。現在のクエリは tombstone の行の分だけ
// 返す行が 2 倍（20 万行）になる。
func CheckEncodeProfileMeaning(ctx context.Context, media store.EncodeProfileMeaningReader, enc config.EncodeConfig) error {
	rows, err := media.ListEncodedMeaningEvidence(ctx)
	if err != nil {
		return fmt.Errorf("listing encoded meaning evidence: %w", err)
	}
	for _, r := range rows {
		p, ok := enc.Profile(r.Profile)
		if !ok {
			continue
		}
		pastCut, cutReadable, container := true, true, ""
		if r.RelPath != "" {
			pastCut, cutReadable = profileCutOf(r.RelPath, r.Profile)
			container = strings.TrimPrefix(path.Ext(r.RelPath), ".")
		}
		if cutReadable && p.Cut != pastCut {
			return fmt.Errorf("encode profile %q: cut=%t but its past encoded assets or rebuild requests were made with cut=%t; "+
				"a name must keep its meaning, so give the changed profile a new name", r.Profile, p.Cut, pastCut)
		}
		if container != "" && p.Container != container {
			return fmt.Errorf("encode profile %q: container=%q but active encoded assets use %q; "+
				"a name must keep its meaning, so give the changed profile a new name", r.Profile, p.Container, container)
		}
	}
	return nil
}
