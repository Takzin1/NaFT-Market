#!/usr/bin/env python3
"""Build docs/media/demo-flow.gif from the E2E flow frames.

    node tests/e2e/market-web.e2e.mjs --frames <dir>
    python3 scripts/docs/make-demo-gif.py <dir> docs/media/demo-flow.gif [font.ttf]
    node tests/e2e/p82-distribution.e2e.mjs --frames <dir>
    python3 scripts/docs/make-demo-gif.py <dir> docs/media/p82-distribution-flow.gif [font.ttf] --set p82
    node tests/e2e/reviewer-demo.e2e.mjs --frames <dir>
    python3 scripts/docs/make-demo-gif.py <dir> docs/media/p83-reviewer-demo.gif [font.ttf] --set p83

Every frame is a real screenshot of the web UI taken by the E2E run. The caption bar adds the
step and a fixed notice that the assets are synthetic and settlement is simulated. Needs Pillow
and a Japanese font (default: IPA P Gothic); neither is a dependency of the repository.
"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

STEPS = [
    ('f01-market', 'マーケット：合成資産の一覧と状態'),
    ('f02-register', '出品者：NaFT の証憑を検査して取り込み、合成資産を登録'),
    ('f03-quote', '購入者：手数料、期限、価格情報の状態を含む見積'),
    ('f04-settled', '注文が約定し、内部台帳の上で模擬決済'),
    ('f05-relay', '市場管理者：NaFT Core の証憑失効イベントを市場へ送る'),
    ('f06-suspended', '影響を受けた資産だけが取引停止'),
    ('f07-trade-stopped', '取引画面：停止の理由と次の手順を表示'),
    ('f08-reverify', 'リスク管理者：後継の証憑を確認して再開を判断'),
    ('f09-resumed', '取引を再開。証憑の付け替えの履歴が残る'),
]
STEPS_P82 = [
    ('p82-f01-policy', '組合：合成の生産者を登録し、分配ポリシーを作成（承認は別の人）'),
    ('p82-f02-run', '円建ての模擬決済が完了すると、同じ処理で分配を計算'),
    ('p82-f03-statement', '生産者：自分の明細と計算の根拠だけを見る'),
    ('p82-f04-frozen', '証憑が失効：その資産の未払いの分配だけを凍結'),
    ('p82-f05-unrelated', '関係のない資産の分配と模擬の振込は続く'),
    ('p82-f06-paid', '後継の証憑で人が再開を判断し、保留していた振込も完了（模擬）'),
]
STEPS_P83 = [
    ('r01-market', 'マーケット：合成資産の一覧（金額は円で表示）'),
    ('r02-yen-quote', '購入者：SIM-JPYC 建ての見積（手数料は切り上げ、円で併記）'),
    ('r03-impact-scenarios', 'NaFT Core の変更：ノード単位・クレーム単位・正解を並べ、正解と違う所に印'),
    ('r04-stop-path', '証憑の取り下げ：止めるのは1資産だけ。変更から資産までの経路を表示'),
    ('r05-follow-up', '来歴だけの変更：取引は止めずに追跡'),
    ('r06-research', '研究コンソール：同じシナリオで A〜D を切り替え（測定値だけ）'),
    ('r07-research-scale', '合成の 10,000件：4方式の比較と、依存グラフの欠けを注入した結果'),
    ('r08-race-held', '約定済み・決済待ちの取引は、停止と同時に決済を保留'),
    ('r09-stale-quote', '停止の前に取った見積は、再開の後でも使えない（エポックの照合）'),
    ('r10-after-restart', '再起動：ジャーナルから同じ状態を復元。止めた資産は止まったまま'),
    ('r11-trading-resumed', '影響のない資産の取引は、再起動の後も続けられる'),
]
NOTICE = '合成資産・模擬決済（研究用サンドボックス。実際の価値の移動はありません）'


def main():
    argv = [a for a in sys.argv[1:] if a not in ('--set', 'p82', 'p83')]
    steps = STEPS_P83 if '--set' in sys.argv and 'p83' in sys.argv else STEPS_P82 if '--set' in sys.argv and 'p82' in sys.argv else STEPS
    frames_dir, out = Path(argv[0]), Path(argv[1])
    font_path = argv[2] if len(argv) > 2 else '/usr/share/fonts/opentype/ipafont-gothic/ipagp.ttf'
    width = 960
    big, small = ImageFont.truetype(font_path, 24), ImageFont.truetype(font_path, 17)
    images = []
    for i, (name, caption) in enumerate(steps, 1):
        shot = Image.open(frames_dir / (name + '.png')).convert('RGB')
        shot = shot.resize((width, round(shot.height * width / shot.width)), Image.LANCZOS)
        bar = 74
        canvas = Image.new('RGB', (width, shot.height + bar), (11, 31, 58))
        canvas.paste(shot, (0, 0))
        draw = ImageDraw.Draw(canvas)
        draw.text((18, shot.height + 10), f'{i}/{len(steps)}  {caption}', font=big, fill=(255, 255, 255))
        draw.text((18, shot.height + 44), NOTICE, font=small, fill=(242, 201, 76))
        images.append(canvas.quantize(colors=128, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE))
    durations = [2600] * (len(images) - 1) + [4000]
    out.parent.mkdir(parents=True, exist_ok=True)
    images[0].save(out, save_all=True, append_images=images[1:], duration=durations, loop=0, optimize=True)
    print(f'{out}: {len(images)} frames, {out.stat().st_size} bytes')


if __name__ == '__main__':
    main()
