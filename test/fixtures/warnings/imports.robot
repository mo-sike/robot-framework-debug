*** Settings ***
Library    NoSuchLibrary    # wrong
Library    lib/Missing.py    # wrong
Library    ${UNKNOWN}/Missing.py
Library    Remote    http://127.0.0.1:1
Resource    parts/missing.resource    # wrong
Variables    missing.yaml    # wrong

*** Test Cases ***
Maybe From A Missing Library
    Some Keyword
