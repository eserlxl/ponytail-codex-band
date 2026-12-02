# ponytail-codex-band

Codex oturumlarında kullanılan tokenları Ponytail Band panosunda proje bazında gösteren yerel eklenti. Node.js 22.13 veya üstü gerekir.

## Kurulum

Proje dizininde çalıştırın.

```sh
codex plugin marketplace add "$PWD"
codex plugin add ponytail-codex-band@ponytail-codex-band
```

Yeni bir Codex oturumu açın ve `/hooks` ekranında Stop hook’unu inceleyip etkinleştirin. Hook, her tur sonunda oturum satırını günceller. [Codex hook belgeleri](https://developers.openai.com/codex/hooks)

## Geçmiş oturumlar

Codex içinde `$ponytail-codex-import` becerisini çağırın veya proje dizininde çalıştırın.

```sh
node --no-warnings hooks/sync-band.js --import
```

Komut `$CODEX_HOME/sessions` ve `$CODEX_HOME/archived_sessions` içindeki rollout kayıtlarını tarar. Varsayılan Codex dizini `~/.codex`, pano ise `~/.config/ponytail/band/board.html` yolundadır. Hedefi `PONYTAIL_BAND_DIR` ile değiştirebilirsiniz. Eklenti, kurulu Ponytail pano şablonunu kullanır. Başka bir kurulum için `PONYTAIL_PLUGIN_DIR` verilebilir. Şablon bulunamazsa bağımsız HTML üretir.

Her oturum tam kimliğiyle bir kez yazılır. Alt ajanlar ayrı satırlarda görünür. Toplam ve çıktı tokenları Codex’in birikimli sayaçlarından gelir. Önbellek ve akıl yürütme tokenları toplama ikinci kez eklenmez. Eski kayıtlarda son geçerli kullanım özeti okunur. Kendi kullanımını ayıracak sayaç taşımayan çatallanmış oturumlar atlanır. Model sütunu son görülen modeli, süre alanı kayıtta tamamlanmış turların ölçülen süresini gösterir. Kullanım verisi dolar maliyeti, Ponytail seviyesi veya test sonucu vermediği için bu alanlar boş kalır.

CSV ve HTML yereldir. Kayıtta varsa ilk kullanıcı mesajının en fazla 100 karakteri görev başlığı olarak panoya yazılır. Mevcut Claude ve Antigravity kayıtları korunur.

## Test

```sh
npm test
```

Pano ve CSV yardımcıları GPL-3.0-or-later lisanslı ponytail-agy-band projesinden uyarlanmıştır. Lisans metni LICENSE dosyasındadır.
