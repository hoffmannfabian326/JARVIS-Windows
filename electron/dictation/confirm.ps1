param([string]$Culture = "de-DE", [int]$Seconds = 6)

# Kurze Ja/Nein-Bestaetigung ueber die Windows-Spracherkennung.
# Ein kleines Regelvokabular ist deutlich treffsicherer als freies Diktat -
# und es kann nicht versehentlich einen ganzen Satz als Bestaetigung deuten.

Add-Type -AssemblyName System.Speech

# Node liest die Ausgabe als UTF-8 (siehe listen.ps1).
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8

$seconds = [Math]::Min(10, [Math]::Max(3, $Seconds))
$engine = $null

if ($Culture) {
  try {
    $cultureInfo = [System.Globalization.CultureInfo]::GetCultureInfo($Culture)
    $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine -ArgumentList $cultureInfo
  } catch {
    $engine = $null
  }
}

if ($null -eq $engine) {
  $payload = @{ ok = $false; error = "Die Windows-Spracherkennung (de-DE) ist nicht installiert. Installiere das deutsche Sprachpaket in den Windows-Einstellungen." }
  $payload | ConvertTo-Json -Compress
  exit 0
}

try {
  $choices = New-Object System.Speech.Recognition.Choices
  $choices.Add([string[]]@("ja", "nein", "ja bitte", "nein danke", "abbrechen", "okay", "in ordnung"))

  $builder = New-Object System.Speech.Recognition.GrammarBuilder
  $builder.Append($choices)
  $grammar = New-Object System.Speech.Recognition.Grammar($builder)

  $engine.LoadGrammar($grammar)
  $engine.SetInputToDefaultAudioDevice()
  $engine.EndSilenceTimeout = [TimeSpan]::FromSeconds(0.9)
  $result = $engine.Recognize([TimeSpan]::FromSeconds($seconds))

  if ($null -ne $result -and $result.Text) {
    $payload = @{ ok = $true; text = $result.Text }
  } else {
    $payload = @{ ok = $false; error = "no-speech" }
  }
} catch {
  $message = $_.Exception.Message -replace '"', "'"
  $payload = @{ ok = $false; error = $message }
} finally {
  if ($null -ne $engine) { $engine.Dispose() }
}

$payload | ConvertTo-Json -Compress
