# Yarış öncesi hazırlık listesi (Robotour 2027, tasarım a)

Bu liste `catalog.json` (parça başına `hazirlik` satırları), `wiring.json` (kablo demeti) ve `power.json` (güç modeli) dosyalarından derlendi. Kural maddeleri Robotour kurallarının 14 Şubat 2026 tarihli 11. sürümüne dayanır. "(tahmin)" yazan değerler ölçülmemiştir. Robot kurulunca ölçülüp ilgili JSON dosyasına yazılır.

## 1. Haftalar önce (atölyede)

- [ ] Hoverboard kartına EFeru FOC yazılımı (VARIANT_USART, USART2, 115200 8N1) yüklendi. `I_DC_MAX` değeri 17 A yerine 12 A olarak derlendi, çünkü kontaktörün AC-3 değeri 12 A. Yedek kart da aynı derlemeyle yüklendi.
- [ ] CP2102'nin hoverboard yan kart kablosundaki kırmızı 15 V teli kesildi ve izole edildi. EFeru uyarısına göre bu tel her şeyi yakar.
- [ ] Kontaktörün üç ana kontağı seri bağlandı (1→2, 2→3 köprüsü, 4→5 köprüsü, çıkış 6). 36-42 V DC kesme değeri doğrulanmadığı için bağlantıyı bir elektrikçi onayladı.
- [ ] Acil stop döngüsü kuruldu ve denendi: LM2596 24 V OUT+ → mantar NC (1-2) → bobin A1, A2 → OUT−. Mantara basınca bobin düşer ve 36 V hoverboard kartından kesilir. Jetson açık kalır.
- [ ] Kontaktörün 13-14 yardımcı kontağı Nano D11'e bağlandı. Yazılım acil stopun basılı olduğunu bu girişten okuyor.
- [ ] Branş sigortaları takılı ve değerleri yazılı: Jetson kolu 5 A, bobin kolu 1 A, siren ve lamba kolu 2 A. Her değerden 2 yedek çantada.
- [ ] Pololu girişine 33-100 µF / 63 V elektrolitik kondansatör lehimlendi (tahmin değer). Uzun giriş kablosunda oluşan gerilim sıçramasına karşıdır.
- [ ] LM2596 çeviriciler yük bağlanmadan 24,0 V ve 12,0 V'a ayarlandı. Trimpotlar sabitlendi. Çıkışlar 30 V ve 42 V girişte ölçüldü.
- [ ] USB güç bütçesi çözüldü. `power.json` tepe USB akımını ~1,76 A, tipik akımı ~0,7 A hesaplıyor (tahmin). Tek Jetson portunun standart sınırı 0,9 A. Lidar ve kamera doğrudan Jetson'un USB-A portlarına takıldı ya da hub harici 5 V ile beslendi.
- [ ] Lidar USB adaptörü kutudan çıktı ya da ayrıca alındı. Lidar USB kablosunun güç damarı 24 AWG ya da daha kalın. 28 AWG kabloda 0,8 A başlangıç akımında gerilim 4,8 V altına düşebilir.
- [ ] Jetson DC jakının ölçüsü (5,5×2,5 mm varsayıldı) ve merkez + polaritesi multimetreyle doğrulandı.
- [ ] Kablolar `wiring.json` güzergâhlarında, kelepçe noktalarında (`ties`) bağlandı. Kutu duvarı rakorları sıkıldı ve hortumla su testi yapıldı.
- [ ] Paket BMS'inin aşırı akım ve düşük gerilim kesimi ölçüldü. İç direnç yük altında ölçüldü (ΔV/ΔI). Model 0,30-0,50 Ω varsayıyor (tahmin).
- [ ] Lamba ve siren akımı ölçülüp `power.json` dosyasına yazıldı. Şu an yer tutucu değerler var.
- [ ] udev kuralları kuruldu: Nano, iki CP2102 ve lidar sabit adla görünüyor. CP2102'lerin seri numaraları aynıysa eşleme port yoluyla (by-path) yapılır.

## 2. Homologasyon (kural maddeleri)

- [ ] Acil stop kırmızı, robota sabit, iç dairesi en az Ø2 cm. Homologasyonda denenir: basınca motor gücü kesilir.
- [ ] Acil stoptan sonra yeniden başlatma: mantar çevirerek bırakılır, kontaktör çeker, hoverboard kartı güç düğmesiyle açılır (EFeru güç mandalı). Bu sıra ekipçe ezberlendi.
- [ ] Varış sinyali (siren ve lamba) 10 m'den duyuluyor ve görülüyor.
- [ ] Yeşil "YÜKLEME TAMAM" düğmesi hakemin göreceği yerde ve etiketli. Nano girişinde 50 ms süzgeç denendi.
- [ ] Robot kendisi durunca lamba yanıp sönüyor. Kurallara göre bu durum ceza almaz. Yoldan çıkmak, çarpışma ve STOP kullanmak −5 puandır.
- [ ] Hız sınırı yazılımda 2,5 m/s'nin altında sabit.
- [ ] Fıçı beşiği: hakem fıçıyı aletsiz koyup alabiliyor. Fıçı 10° rampada kaymıyor.

## 3. Yarış günü sabahı

- [ ] İki paket 42 V'a dolu. Boşta gerilimleri ölçülüp etiketlerine yazıldı. Yedek pakete XT60H dişi takılı.
- [ ] MCB açıkken ana paket takıldı, sonra MCB kapatıldı. Jetson açıldı, kayıt servisi başladı.
- [ ] GNSS turdan en az 15 dakika önce açık havada fix aldı (soğuk başlatma). UBX ayarı 5 Hz ve 115200 baud olarak kalıcı.
- [ ] BNO085 manyetik kalibrasyonu yarış alanında, motorlar açıkken yapıldı.
- [ ] Kamera pozlaması, kazancı ve beyaz dengesi `v4l2-ctl` ile kilitlendi. Mercek temiz.
- [ ] `dmesg` kontrolü: lidar başlangıcında USB hatası yok. Bütün cihazlar takılıyken hub ve Jetson portları sorunsuz.
- [ ] SSD'de en az 100 GB boş yer var. Önceki günün kayıtları dışarı alındı.
- [ ] Mekanik kontrol: döner teker yatağı gresli, vidalar kontralı, direkler sallanmıyor, kablo bağları yerinde.

## 4. Gün boyu enerji planı (tahmin)

`power.json` modeline göre (tahmin):

- Otel yükü (Jetson, sensörler, bobin, kart boşta) tipik **~29 W**. Sürüş gücü bunun yanında küçük: düz asfaltta 1 m/s'de ~11 W.
- Kullanılabilir enerji (yaşlanma payıyla): ana paket ~135 Wh, yedek paket ~160 Wh.
- Kurallarda bir tur 60 dakika. 60 dakikalık bir tasarım turu ~41 Wh harcar, yani bir paket ~3 tur yeter. Istrobotics'in 2026'daki en uzun kayıt penceresi (134 dk) bu modelle ~70 Wh eder.
- Istrobotics'in 2026 yarış günü profiliyle (09:12-16:10, başka takımın robotu) gün toplamı **~222 Wh**. Bu bir paketi aşar, iki paket ise yeter. Modelde paket değişimi 3. turdan önce (~12:25) yapılıyor.
- Paket değişimi tek XT60 üzerinden yapılır ve Jetson yeniden başlar (~1 dk). Değişim yalnız servis alanında, tur aralarında yapılır. Istrobotics 2026'da 4. turda Jetson'u düşük UPS geriliminde kaybetti. Paket gerilimi her tur öncesi okunur.
- EFeru kartı 36,0 V'ta hafif, 35,0 V'ta hızlı bip çalar. Durunca 33,7 V'ta kendini kapatır. Bip başlarsa o tur bittiğinde paket değiştirilir.
- Tur aralarında acil stop basılı beklenir. Bobin ~4,7 W harcamaz. Motor gücü kesik olduğu için tekerler serbest döner: robot düz zeminde bekletilir ya da takozlanır.
- Servis alanında priz olup olmadığı organizatöre sorulur. Priz varsa öğle arasında şarj edilir (4,4 Ah paket 2 A ile ~2,5-3 saat, tahmin).

## 5. Her tur öncesi (2 dakika)

- [ ] Paket gerilimi okundu: 37 V'un altındaysa paket değiştirilir (tahmin eşik).
- [ ] Acil stop bir kez basıldı ve bırakıldı. Kontaktör sesi geldi. Kart güç düğmesiyle açıldı. D11 geri bildirimi yazılımda görüldü.
- [ ] GNSS fix var. hAcc değeri kayıtta.
- [ ] Lidar dönüyor, kamera görüntü veriyor. Üç sonarın değerleri makul.
- [ ] Siren ve lamba kısa bir testle çalıştı.
- [ ] Kayıt (rosbag) başladı.

## 6. Yarış çantası

- [ ] Yedek paket (dolu), şarj aleti 42 V 2 A, uzatma kablosu.
- [ ] ST-Link V2 ve derleme ortamı kurulu laptop (yükleme provası yapıldı).
- [ ] Yedek hoverboard kartı (EFeru yüklü), yedek BNO085, yedek CP2102, yedek XT60H çiftleri.
- [ ] Sigortalar: 5 A, 1 A ve 2 A, her birinden 2'şer adet.
- [ ] Havya, kalay, makaron, yüksük pensesi, multimetre (yedek pili ile), kablo bağı, kelepçe tabanları, yedek vidalar.
- [ ] Kablolu Xbox 360 kumanda (elle sürüş ve veri toplama için; turda robottan çıkarılır).
